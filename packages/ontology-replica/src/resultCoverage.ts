import { BackendError } from "@party-stack/ontology-backend";
import {
    CurrentUser,
    CurrentExecutionContext,
    CurrentQueryAuthorization,
    CurrentActionAuthorization,
} from "@party-stack/ontology-backend/policy";
import { queryMaterializer, waitForProgress, type LiveQueryBatch } from "@party-stack/ontology-backend/query";
import { planTemporalQuery } from "@party-stack/ontology-spec/query/ir";
import { Table } from "@party-stack/ontology-storage/tables";
import { Cause, Effect, Exit, Fiber, Queue, Stream } from "effect";
import type { LiveQueryOptions } from "./liveQuery.js";
import type { QueryDocument } from "@party-stack/ontology-spec";

type BatchStream = Stream.Stream<LiveQueryBatch, BackendError>;
type Notification = { sequence: number; batch: LiveQueryBatch };
type Roots = LiveQueryBatch["roots"];
interface Checkpoint {
    readonly read: Effect.Effect<Roots | undefined, BackendError>;
    readonly write: (roots: Roots | undefined, current: () => boolean) => Effect.Effect<void, BackendError>;
}
const identity = Table.make<unknown>({ name: "live-result" });
const address = (document: QueryDocument, options: LiveQueryOptions) =>
    Effect.try({
        try: () => identity.encode([document, options.inputs]),
        catch: () =>
            new BackendError({
                kind: "InvalidRequest",
                operation: "liveQuery",
                retryable: false,
                message: "Invalid query or input value.",
            }),
    });
const grouped = (doc: QueryDocument) =>
    doc.select.length > 0 &&
    doc.select.every(
        (root) =>
            root.kind === "sub" &&
            root.value.query.groupBy &&
            root.value.query.accuracy !== "approximate" &&
            root.value.query.select.every((item) => item.kind === "field" && !item.value.ensureContent)
    ) &&
    !planTemporalQuery(doc);

// Only a replica's fixed capability can be shared. Invocation-scoped
// readers and private grants never participate in reuse or persistence.
const privateReader = Effect.gen(function* () {
    return (
        (yield* CurrentQueryAuthorization) !== undefined ||
        (yield* CurrentActionAuthorization) !== undefined ||
        (yield* CurrentExecutionContext) !== undefined ||
        (yield* CurrentUser) !== undefined
    );
});

/** One materialized answer per exact document and argument set. A sequence
 * belongs to this process. It is never interpreted as a source cursor. */
function view() {
    const state = queryMaterializer();
    const listeners = new Set<Queue.Queue<Notification, BackendError>>();
    let head: Notification | undefined;
    const baseline = (): Notification | undefined =>
        head && { sequence: head.sequence, batch: state.reset(head.batch) };
    return {
        worker: undefined as Fiber.Fiber<void, BackendError> | undefined,
        saving: 0,
        get latest() {
            return head;
        },
        baseline,
        publish(batch: LiveQueryBatch) {
            const changed =
                batch.reset ||
                head?.batch.completeness !== batch.completeness ||
                Object.keys(batch.roots).length > 0;
            state.apply(batch);
            head = { sequence: (head?.sequence ?? 0) + 1, batch };
            return { notification: head, changed };
        },
        notify(item: Notification) {
            for (const listener of listeners) Queue.offerUnsafe(listener, item);
        },
        listen(queue: Queue.Queue<Notification, BackendError>) {
            // Join and snapshot synchronously. A reader needn't force other
            // observers to reset or ask the server for another snapshot.
            listeners.add(queue);
            const current = baseline();
            if (current) Queue.offerUnsafe(queue, current);
            let through = 0;
            return Stream.fromQueue(queue).pipe(
                Stream.map((next) => {
                    if (next.sequence <= through) return undefined;
                    // A stalled reader may lose patches in its bounded mailbox.
                    // Recover all roots together, including row keys and order.
                    const value = next.sequence === through + 1 || next.batch.reset ? next : baseline()!;
                    through = value.sequence;
                    return value.batch;
                }),
                Stream.filter((v) => v !== undefined)
            );
        },
        close(cause: Cause.Cause<BackendError>) {
            for (const listener of listeners) Queue.failCauseUnsafe(listener, cause);
        },
        release(queue: Queue.Queue<Notification, BackendError>) {
            listeners.delete(queue);
            return !listeners.size;
        },
    };
}

/** Scope all leases to one authorized replica. Never combine state from two
 * users by comparing query text or an upstream location alone. */
export const makeResultCoverage = Effect.fnUntraced(function* (
    admit: Effect.Effect<void, BackendError>,
    checkpoint: (key: string) => Checkpoint
) {
    const scope = yield* Effect.scope;
    const active = new Map<string, ReturnType<typeof view>>();
    const join = Effect.fnUntraced(function* (
        key: string,
        updates: BatchStream,
        persist: boolean,
        aggregate: boolean
    ) {
        const queue = yield* Queue.sliding<Notification, BackendError>(8);
        const running = active.get(key);
        const reader = running ?? view();
        const stream = reader.listen(queue);
        const current = () => active.get(key) === reader;
        const drop = () => {
            if (current()) active.delete(key);
        };
        let destination: Checkpoint | undefined;
        const save = (item: Notification) =>
            (destination ??= checkpoint(key)).write(
                item.batch.completeness === "complete" ? reader.baseline()!.batch.roots : undefined,
                () => current() && reader.latest === item
            );
        const first = persist && ++reader.saving === 1;
        if (!running) {
            active.set(key, reader);
            reader.worker = yield* updates.pipe(
                Stream.runForEach((batch) =>
                    Effect.gen(function* () {
                        const { notification, changed } = reader.publish(batch);
                        if (changed && reader.saving) yield* save(notification);
                        reader.notify(notification);
                    })
                ),
                Effect.tapError((error) =>
                    aggregate &&
                    (error.kind === "Forbidden" || error.kind === "Unauthenticated" || !error.retryable)
                        ? checkpoint(key).write(undefined, current)
                        : Effect.void
                ),
                Effect.onExit((exit) =>
                    Effect.sync(() => {
                        drop();
                        reader.close(Exit.isFailure(exit) ? exit.cause : Cause.interrupt());
                    })
                ),
                Effect.interruptible,
                Effect.forkIn(scope, { startImmediately: true })
            );
        }
        return {
            stream,
            // A new checkpoint reader may join an already complete view.
            initial: running && first && reader.latest ? save(reader.latest) : Effect.void,
            stop: Effect.suspend(() => {
                if (persist) reader.saving--;
                if (!reader.release(queue)) return Effect.void;
                drop();
                return Fiber.interrupt(reader.worker!);
            }),
        };
    });
    const cached = Effect.fnUntraced(function* (document: QueryDocument, options: LiveQueryOptions) {
        if (
            !options.checkpoint ||
            options.waitFor !== "local" ||
            !grouped(document) ||
            (yield* privateReader)
        )
            return;
        yield* admit;
        const key = yield* address(document, options);
        const head = active.get(key)?.baseline();
        if (head) return head.batch;
        const roots = yield* checkpoint(key).read;
        if (roots) return { roots, reset: true, completeness: "local" } satisfies LiveQueryBatch;
    });
    const observe = (document: QueryDocument, options: LiveQueryOptions, updates: BatchStream): BatchStream =>
        waitForProgress(
            Stream.unwrap(
                Effect.gen(function* () {
                    yield* admit;
                    if (yield* privateReader) return updates;
                    const key = yield* address(document, options);
                    const aggregate = grouped(document);
                    const persist = aggregate && options.checkpoint === true;
                    // Recovered answers are hints. The incoming feed still starts
                    // at its own reset. Never apply a delta to a disk baseline.
                    const saved =
                        persist && options.waitFor === "local" && !active.get(key)?.latest
                            ? yield* checkpoint(key).read
                            : undefined;
                    const sub = yield* Effect.acquireRelease(
                        join(key, updates, persist, aggregate),
                        (s) => s.stop
                    );
                    yield* sub.initial;
                    return saved && active.has(key) && !active.get(key)?.latest
                        ? Stream.concat(
                              Stream.make({
                                  completeness: "local",
                                  reset: true,
                                  roots: saved,
                              } satisfies LiveQueryBatch),
                              sub.stream
                          )
                        : sub.stream;
                })
            ),
            options.waitFor
        );
    return { cached, observe };
});
