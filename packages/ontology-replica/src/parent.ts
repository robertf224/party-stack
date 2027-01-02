import { BackendError, liveQueryHandler } from "@party-stack/ontology-backend";
import { Clock, Effect, Queue, Random, Ref, Stream } from "effect";
import { deliveryRecovery } from "./recovery.js";
import { whileOnline } from "./watch.js";
import type { ReplicaService } from "./engine.js";
import type { OntologyBackendService, SpeculativeReplication } from "@party-stack/ontology-backend";

/** The kernel needs only the bound session operations while forwarding a child write. */
export type BoundParent = Pick<OntologyBackendService, "sourceId" | "supportsIdempotency"> &
    SpeculativeReplication;

/** Both an authority and a parent can be a delivery source. A lease only adds
 * ordered submissions and action interest to the existing live query. */
export type DeliverySource = Pick<OntologyBackendService, "sourceId" | "liveQuery" | "speculative">;
export const bindParent = (backend: DeliverySource): BoundParent | undefined => {
    const { speculative, sourceId } = backend;
    // Keep dynamic method lookup when a followed definition reopens its engine.
    return (
        speculative &&
        Object.create(speculative, {
            sourceId: { value: sourceId },
            supportsIdempotency: { value: true },
        })
    );
};

interface ParentAuthentication {
    readonly awaitActive?: Effect.Effect<void>;
    readonly generation: Effect.Effect<number>;
    readonly awaitActivation: (after: number) => Effect.Effect<void>;
}

/** Parent forwarding owns action events and deadlines independently of row delivery. */
const runParentActions = Effect.fnUntraced(function* (options: {
    readonly child: ReplicaService;
    readonly queue: Queue.Queue<void>;
    readonly run: Effect.Effect<void, BackendError>;
    readonly onError: (error: BackendError) => Effect.Effect<void>;
    readonly retryIntervalMs: number;
}) {
    for (;;) {
        yield* Queue.clear(options.queue);
        // A link change wakes this queue. Never interrupt an in-flight
        // submission or mark a parked action as attempted while offline.
        if (!(yield* options.child.connectivity.online)) {
            yield* Queue.take(options.queue);
            continue;
        }
        // Acceptance has already transferred this action to the parent. Its row
        // delivery may lag; that must not block handing off the next action.
        const first = (yield* options.child.pending).find((entry) => entry.state !== "acknowledged");
        const result =
            first && (first.state === "queued" || first.state === "sending")
                ? yield* Effect.result(options.run)
                : undefined;
        if (result?._tag === "Failure") yield* options.onError(result.failure);
        const head = (yield* options.child.pending).find((entry) => entry.state !== "acknowledged");
        const now = yield* Clock.currentTimeMillis;
        const retryAt =
            !head || head.state === "blocked" || head.state === "acknowledged"
                ? undefined
                : head.nextAttemptAt !== undefined
                  ? head.nextAttemptAt
                  : result?._tag === "Failure" && result.failure.retryable
                    ? now + Math.max(options.retryIntervalMs, result.failure.retryAfterMs ?? 0)
                    : undefined;
        if (retryAt === undefined) yield* Queue.take(options.queue);
        else yield* Effect.raceFirst(Queue.take(options.queue), Effect.sleep(Math.max(1, retryAt - now)));
    }
});

/** Retained delivery uses the same query entry point with or without a
 * parent lease. Session controls never have an independent data stream. */
export function bindSession(
    speculative: SpeculativeReplication,
    open: ReplicaService["subscribeClient"] | undefined,
    acknowledge: ReplicaService["acknowledgeDelivery"]
) {
    return {
        // A direct session is an in-process hop. The RPC transport sets
        // its own networks when it forwards this session remotely.
        networks: [] as const,
        speculative,
        liveQuery: liveQueryHandler(undefined, {
            acknowledge: { speculative: open && acknowledge },
            open: (query, { delivery: { client, policy, resume } }) =>
                client && open
                    ? open(client.session, { query, generation: client.generation }, policy, resume)
                    : Effect.fail(
                          new BackendError({
                              operation: "liveQuery",
                              kind: "NotImplemented",
                              message: "Client delivery requires a live parent session.",
                              retryable: false,
                          })
                      ),
        }),
    };
}

export const sessionControls = (parent: ReplicaService): SpeculativeReplication => ({
    outbox: { remove: parent.remove, retry: parent.retry, edit: parent.edit },
    openClient: parent.openClient,
    read: parent.readClient,
    updateView: parent.updateClientView,
    submit: parent.submitClient,
    acknowledge: parent.acknowledgeClient,
});

// A followed definition can replace a running engine. Stop its old
// readers so that clients resume against the new engine and contract.
export const sessionDelivery =
    (parent: ReplicaService): ReplicaService["subscribeClient"] =>
    (...args) =>
        Effect.map(parent.subscribeClient(...args), (opened) => ({
            ...opened,
            frames: Stream.interruptWhen(opened.frames, parent.retired),
        }));

export const kernelSessions = (parent: ReplicaService) =>
    bindSession(sessionControls(parent), sessionDelivery(parent), parent.acknowledgeDelivery);

/** Selected delivery has one installer. Local selection changes reacquire its
 * scoped producer; installed row witnesses survive action-only interest changes.
 * A changed row region requires an installed baseline. An uninstalled target
 * with unchanged row selection can replay before newer action interests.
 */
export const connectReplicaDelivery = Effect.fn("Replica.connectDelivery")(function* (
    child: ReplicaService,
    backend: DeliverySource,
    options?: {
        /** Upper bound on the wait before reconnecting; each wait is jittered between half of it
         * and all of it. Default one second. */
        readonly retryIntervalMs?: number;
        readonly authentication?: ParentAuthentication;
    }
) {
    const source = bindParent(backend);
    const retry = options?.retryIntervalMs ?? 1_000;
    const error = yield* Ref.make<BackendError | undefined>(undefined);
    const selectionWake = yield* Queue.sliding<void>(1);
    const changes = yield* child.subscribeChanges;
    yield* Stream.runForEach(changes, () => Queue.offer(selectionWake, undefined)).pipe(Effect.forkScoped);
    yield* Effect.forkScoped(
        Effect.gen(function* () {
            const span = yield* Effect.currentSpan;
            let immediateSnapshotRecovery = true;
            for (;;) {
                yield* options?.authentication?.awaitActive ?? Effect.void;
                const authenticationGeneration = yield* (
                    options?.authentication?.generation ?? Effect.succeed(0)
                );
                const result = yield* Effect.result(
                    Effect.scoped(
                        Effect.gen(function* () {
                            const opened = yield* child.openParentDelivery(backend);
                            span.event("replica.subscribed", yield* Clock.currentTimeNanos, {
                                diagnostic: true,
                                generation: opened.generation,
                            });
                            let sent = opened.generation;
                            const viewSent = yield* Queue.sliding<void>(1);
                            // ACK releases the next capture. When the child already wants a newer
                            // view, give the existing sender a chance to publish it first. Wait
                            // outside installation, for this generation only, and never cancel an
                            // in-flight update if the parent is slow to acquire the new leases.
                            const awaitView = Effect.fnUntraced(function* (generation: number) {
                                yield* Queue.offer(selectionWake, undefined);
                                while (sent < generation) yield* Queue.take(viewSent);
                            });
                            let changes = 0;
                            const consume = Stream.runForEach(opened.subscription.frames, (frame) =>
                                Effect.gen(function* () {
                                    if (frame.part === 0) changes = 0;
                                    changes += frame.changes.length;
                                    const installed = yield* child.receiveDelivery(frame, opened.generation);
                                    if (!installed) return;
                                    span.event("replica.applied", yield* Clock.currentTimeNanos, {
                                        diagnostic: true,
                                        sequence: installed.position.sequence,
                                        changes,
                                        kind: frame.kind,
                                    });
                                    yield* Ref.set(error, undefined);
                                    yield* child.reportReplicationFailure();
                                    const meta = installed.metadata;
                                    // A replayed same-row target can precede the current
                                    // action interests. Its delivery ACK unlocks the latest
                                    // capture; semantic pruning waits for that current view.
                                    const requested =
                                        source && meta.client
                                            ? yield* child.parentDeliveryGeneration
                                            : undefined;
                                    if (source && meta.client && meta.generation === requested)
                                        yield* source
                                            .acknowledge(
                                                opened.session ?? meta.client,
                                                meta.revision,
                                                meta.client.deliveredThrough,
                                                meta.generation
                                            )
                                            .pipe(
                                                Effect.withSpan("Replica.acknowledgeParent", {
                                                    attributes: {
                                                        streamId: installed.position.streamId,
                                                        sequence: installed.position.sequence,
                                                        generation: meta.generation,
                                                        revision: meta.revision,
                                                    },
                                                })
                                            );
                                    else if (
                                        source?.updateView &&
                                        opened.session &&
                                        requested !== undefined &&
                                        sent < requested
                                    )
                                        yield* awaitView(requested).pipe(Effect.timeoutOption(250));
                                    yield* opened.subscription.acknowledge(installed.position).pipe(
                                        Effect.withSpan("Replica.acknowledgeDelivery", {
                                            attributes: {
                                                streamId: installed.position.streamId,
                                                sequence: installed.position.sequence,
                                            },
                                        })
                                    );
                                    immediateSnapshotRecovery = true;
                                })
                            );
                            // A selection change edits the open subscription when the
                            // parent supports it, so the subsets both views select keep
                            // their demand and loads. Otherwise, or if the parent no longer
                            // has this subscription open, subscribe again with the new view.
                            const changed = Effect.gen(function* () {
                                for (;;) {
                                    yield* Queue.take(selectionWake);
                                    if ((yield* child.parentDeliveryGeneration) === sent) continue;
                                    const updated =
                                        source && opened.session
                                            ? yield* child
                                                  .updateParentView(source, opened.session)
                                                  .pipe(Effect.catch(() => Effect.succeed(undefined)))
                                            : undefined;
                                    if (updated !== undefined) {
                                        sent = updated;
                                        yield* Queue.offer(viewSent, undefined);
                                        continue;
                                    }
                                    return yield* new BackendError({
                                        operation: "delivery.selection",
                                        kind: "ViewReplaced",
                                        retryable: true,
                                        message: "Selection changed.",
                                    });
                                }
                            });
                            yield* Effect.raceFirst(consume, changed);
                        })
                    ).pipe(
                        Effect.catchDefect((cause) =>
                            Effect.fail(
                                new BackendError({
                                    operation: "delivery",
                                    kind: "Internal",
                                    retryable: false,
                                    message: "The delivery subscription failed unexpectedly.",
                                    cause,
                                })
                            )
                        )
                    )
                );
                if (result._tag === "Failure") {
                    const recovery = deliveryRecovery(result.failure);
                    span.event("replica.disconnected", yield* Clock.currentTimeNanos, {
                        diagnostic: true,
                        errorKind: result.failure.kind,
                        recovery:
                            result.failure.kind === "Unauthenticated" && options?.authentication
                                ? "authentication"
                                : recovery,
                    });
                    if (recovery === "selection") continue;
                    yield* Ref.set(error, result.failure);
                    yield* child.reportReplicationFailure(result.failure);
                    if (result.failure.kind === "Unauthenticated" && options?.authentication) {
                        yield* options.authentication.awaitActivation(authenticationGeneration);
                        continue;
                    }
                    if (recovery === "snapshot") {
                        yield* child.resetParentDelivery;
                        // A lost delivery baseline needs a new snapshot, not a
                        // timed transport retry. Allow one immediate rebuild;
                        // repeated failures without an install still back off.
                        if (immediateSnapshotRecovery) {
                            immediateSnapshotRecovery = false;
                            continue;
                        }
                    }
                    if (source && recovery === "session")
                        yield* child
                            .refreshParent(source)
                            .pipe(Effect.catch((failure) => Ref.set(error, failure)));
                    else if (recovery === "stop") return;
                }
                // Jittered within the interval: children of one parent that lost their streams
                // together (a restart, or a reopen under a new definition) spread their reconnects.
                yield* Effect.sleep(
                    Math.max(
                        1,
                        result._tag === "Failure" ? (result.failure.retryAfterMs ?? 0) : 0,
                        Math.round(retry * (yield* Random.nextBetween(0.5, 1)))
                    )
                );
            }
        }).pipe(
            whileOnline(child.connectivity),
            Effect.withSpan("Replica.delivery", { root: true, attributes: { activity: "subscription" } })
        ),
        { startImmediately: true }
    );
    if (source)
        yield* Effect.forkScoped(
            runParentActions({
                child,
                queue: child.outboxWakeups,
                run: child.forwardParentActions(source),
                onError: (failure) => Ref.set(error, failure),
                retryIntervalMs: retry,
            }),
            { startImmediately: true }
        );
    return { lastError: Ref.get(error) } satisfies ParentConnection;
});

export interface ParentConnection {
    readonly lastError: Effect.Effect<BackendError | undefined>;
}
