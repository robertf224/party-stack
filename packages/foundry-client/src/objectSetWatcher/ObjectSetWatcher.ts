import { Context, Effect, Fiber, Layer, PubSub, Queue, Semaphore, Stream } from "effect";
import { runWatcherConnection } from "./watcher/connection.js";
import { WatcherError } from "./watcher/model.js";
import { runWatcherSession } from "./watcher/session.js";
import type { WatcherOptions } from "./watcher/model.js";
export { WatcherError } from "./watcher/model.js";
export type { WatcherOptions } from "./watcher/model.js";
import type { OntologyClient } from "../client.js";
import type {
    ObjectSetSubscription,
    ObjectSetSubscriptionMessage,
    ObjectSetSubscriptionsMessage,
} from "./types.js";
import type { ObjectSet } from "@osdk/foundry.ontologies";

export interface ObjectSetWatcherService {
    subscribe(objectSet: ObjectSet): Stream.Stream<ObjectSetSubscriptionMessage, WatcherError>;
}
export class ObjectSetWatcher extends Context.Service<ObjectSetWatcher, ObjectSetWatcherService>()(
    "@party-stack/foundry-client/ObjectSetWatcher"
) {
    static readonly layer = (client: OntologyClient, options?: WatcherOptions) =>
        Layer.effect(ObjectSetWatcher, makeObjectSetWatcher(client, options));
}
interface Shared {
    readonly id: string;
    readonly objectSet: ObjectSet;
    readonly events: PubSub.PubSub<ObjectSetSubscriptionMessage>;
    consumers: number;
    disabled: boolean;
    state?: Extract<ObjectSetSubscriptionMessage, { type: "state" }>;
}
const canonical = (value: unknown): unknown =>
    Array.isArray(value)
        ? value.map(canonical)
        : value !== null && typeof value === "object"
          ? Object.fromEntries(
                Object.entries(value)
                    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
                    .map(([key, item]) => [key, canonical(item)])
            )
          : value;
/** Socket sessions exist only while consumers exist. Every socket, timer and consumer is scoped. */
export const makeObjectSetWatcher = Effect.fn("ObjectSetWatcher.make")(function* (
    client: OntologyClient,
    options: WatcherOptions = {}
) {
    const heartbeat = options.heartbeatMs ?? 45000;
    const timeout = options.responseTimeoutMs ?? 30000;
    const retry = options.retryDelayMs ?? 5000;
    if (![heartbeat, timeout, retry].every((value) => Number.isFinite(value) && value > 0))
        return yield* new WatcherError({ reason: "Protocol" });
    const scope = yield* Effect.scope;
    const changes = yield* Queue.sliding<void>(1);
    const gate = yield* Semaphore.make(1);
    const shared = new Map<string, Shared>();
    // Equivalent consumers join the same live entry. Once it is removed,
    // old acknowledgements and frames cannot target its replacement.
    let subscription = 0;
    const active = new Map<string, Shared>();
    let session: Fiber.Fiber<void, never> | undefined;
    let closed = false;
    yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
            closed = true;
            for (const entry of shared.values()) yield* PubSub.shutdown(entry.events);
            yield* Queue.shutdown(changes);
        })
    );
    const desired = (): ObjectSetSubscription[] =>
        [...shared.values()]
            .filter((entry) => !entry.disabled)
            .map((entry) => ({
                id: entry.id,
                objectSet: entry.objectSet,
                propertySet: [],
                referenceSet: [],
            }));
    const publishState = (status: "open" | "closed" | "qos" | "error") =>
        Effect.forEach(
            [...shared.values()],
            (entry) =>
                Effect.suspend(() => {
                    entry.state = { type: "state", status };
                    return PubSub.publish(entry.events, entry.state);
                }),
            { discard: true }
        );
    const publish = Effect.fnUntraced(function* (message: ObjectSetSubscriptionsMessage) {
        if (message.type === "state") {
            for (const update of message.updates) {
                const target = active.get(update.subscriptionId);
                if (!target) continue;
                if (update.status === "error") target.disabled = true;
                target.state = {
                    type: "state",
                    status: update.status,
                    ...(update.reason ? { reason: update.reason } : {}),
                };
                yield* PubSub.publish(target.events, target.state);
            }
        } else {
            const target = active.get(message.subscriptionId);
            if (target)
                yield* PubSub.publish(
                    target.events,
                    message.type === "change"
                        ? { type: "change", updates: message.updates }
                        : { type: "refresh", objectType: message.objectType }
                );
        }
    });
    const logical = runWatcherSession({
        hasDemand: () => desired().length > 0,
        changes,
        connect: () =>
            runWatcherConnection({
                client,
                changes,
                desired,
                publish,
                heartbeatMs: heartbeat,
                responseTimeoutMs: timeout,
            }),
        disconnected: Effect.suspend(() => publishState("closed")),
        retryDelayMs: retry,
    });
    const service: ObjectSetWatcherService = {
        subscribe: (objectSet) =>
            Stream.unwrap(
                Effect.gen(function* () {
                    if (closed) return yield* new WatcherError({ reason: "Closed" });
                    const key = JSON.stringify(canonical(objectSet));
                    let changed = false;
                    const entry = yield* Effect.acquireRelease(
                        gate.withPermits(1)(
                            Effect.gen(function* () {
                                let entry = shared.get(key);
                                if (!entry) {
                                    changed = true;
                                    entry = {
                                        id: String(++subscription),
                                        objectSet,
                                        consumers: 0,
                                        disabled: false,
                                        events: yield* PubSub.bounded<ObjectSetSubscriptionMessage>(256),
                                    };
                                    shared.set(key, entry);
                                    active.set(entry.id, entry);
                                }
                                entry.consumers++;
                                // Foundry rejected this object set. Joining consumers receive
                                // that terminal state; a fresh entry retries after all of its
                                // consumers leave, without resending every subscription per join.
                                return entry;
                            })
                        ),
                        (entry) =>
                            gate.withPermits(1)(
                                Effect.gen(function* () {
                                    entry.consumers--;
                                    if (!entry.consumers) {
                                        shared.delete(key);
                                        active.delete(entry.id);
                                        yield* PubSub.shutdown(entry.events);
                                        yield* Queue.offer(changes, undefined);
                                    }
                                    if (!shared.size && session) {
                                        const stopped = session;
                                        session = undefined;
                                        yield* Fiber.interrupt(stopped);
                                    }
                                })
                            )
                    );
                    const messages = yield* PubSub.subscribe(entry.events);
                    yield* gate.withPermits(1)(
                        Effect.gen(function* () {
                            if (!session) session = yield* Effect.forkIn(logical, scope);
                        })
                    );
                    if (changed) yield* Queue.offer(changes, undefined);
                    const live = Stream.fromEffectRepeat(PubSub.take(messages));
                    // Replay only current facts. A "closed" or "qos" state describes an
                    // earlier connection; the session reports the next state itself.
                    const replay =
                        entry.state && (entry.state.status === "open" || entry.state.status === "error")
                            ? entry.state
                            : undefined;
                    return replay ? Stream.concat(Stream.make(replay), live) : live;
                })
            ),
    };
    return service;
});
