import { BackendError } from "@party-stack/ontology-backend";
import { Clock, Effect, Queue, Random, Ref, Stream } from "effect";
import { deliveryRecovery } from "./recovery.js";
import { superviseWatch } from "./watch.js";
import type { ReplicaService } from "./engine.js";
import type { OntologyBackendService, SpeculativeReplication } from "@party-stack/ontology-backend";

/** The kernel needs only the bound session operations while forwarding a child write. */
export type BoundParent = Pick<OntologyBackendService, "sourceId" | "supportsIdempotency"> &
    SpeculativeReplication;

interface ParentAuthentication {
    readonly awaitActive?: Effect.Effect<void>;
    readonly generation: Effect.Effect<number>;
    readonly awaitActivation: (after: number) => Effect.Effect<void>;
}

/** Parent forwarding owns action events/deadlines, independently of read heartbeats. */
const runParentActions = Effect.fnUntraced(function* (options: {
    readonly child: ReplicaService;
    readonly queue: Queue.Queue<void>;
    readonly run: Effect.Effect<void, BackendError>;
    readonly onError: (error: BackendError) => Effect.Effect<void>;
    readonly retryIntervalMs: number;
}) {
    for (;;) {
        yield* Queue.clear(options.queue);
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

/** The parent's storage determines whether acceptance survives process exit.
 * A memory parent's acceptance is not a persistent durability guarantee.
 */
export const replicaStateSource = (parent: ReplicaService): BoundParent => ({
    sourceId: parent.sourceId,
    supportsIdempotency: true,
    ...speculativeReplication(parent),
});

export const speculativeReplication = (parent: ReplicaService): SpeculativeReplication => {
    // A retired engine (a followed replica reopening) ends its streams, so children resubscribe
    // to the engine that replaces it.
    const end = <A>(stream: Stream.Stream<A, BackendError>) => Stream.interruptWhen(stream, parent.retired);
    return {
        outbox: { remove: parent.remove, retry: parent.retry, edit: parent.edit },
        openClient: parent.openClient,
        read: parent.readClient,
        subscribe: (session, view, policy, resume) =>
            Effect.map(parent.subscribeClient(session, view, policy, resume), (subscription) => ({
                ...subscription,
                frames: end(subscription.frames),
            })),
        accept: parent.acceptClient,
        acknowledgeDelivery: parent.acknowledgeDelivery,
        updateView: parent.updateClientView,
        demand: (subset) =>
            end(
                Stream.concat(
                    Stream.fromEffect(parent.demand(subset).pipe(Effect.andThen(parent.syncSubset(subset)))),
                    Stream.never
                ).pipe(Stream.scoped)
            ),
        subscribeChanges: Effect.map(parent.subscribeChanges, end),
        submit: parent.submitClient,
        acknowledge: parent.acknowledgeClient,
    };
};

/** Selected delivery has one installer. Local selection changes reacquire its
 * scoped producer; installed row witnesses survive action-only interest changes.
 * A changed row region requires an installed baseline. An uninstalled target
 * with unchanged row selection can replay before newer action interests.
 */
export const connectReplicaDelivery = Effect.fn("Replica.connectDelivery")(function* (
    child: ReplicaService,
    source?: BoundParent,
    options?: {
        /** Upper bound on the wait before reconnecting; each wait is jittered between half of it
         * and all of it. Default one second. */
        readonly retryIntervalMs?: number;
        readonly authentication?: ParentAuthentication;
    }
) {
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
                            const opened = yield* child.openParentDelivery(source);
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
                yield* Effect.sleep(Math.max(1, Math.round(retry * (yield* Random.nextBetween(0.5, 1)))));
            }
        }).pipe(
            Effect.withSpan("Replica.delivery", { root: true, attributes: { activity: "subscription" } })
        ),
        { startImmediately: true }
    );
    const syncOnce = source ? child.syncParent(source) : child.syncOnce;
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
    return { syncOnce, lastError: Ref.get(error) } satisfies ParentConnection;
});

export interface ParentConnection {
    readonly syncOnce: Effect.Effect<void, BackendError>;
    readonly lastError: Effect.Effect<BackendError | undefined>;
}

/** One scoped connection, not another Replica engine. Subscriptions are acquired
 * before the initial snapshot. Closing the scope stops transfer without removing
 * work already accepted by the parent or locally retained for a later retry.
 */
export const connectReplicaParent = Effect.fn("Replica.connectParent")(function* (
    child: ReplicaService,
    source: BoundParent,
    options?: {
        readonly retryIntervalMs?: number;
        readonly heartbeatIntervalMs?: number;
        readonly authentication?: ParentAuthentication;
    }
) {
    const retryIntervalMs = options?.retryIntervalMs ?? 1_000;
    const heartbeatIntervalMs = options?.heartbeatIntervalMs ?? 60_000;
    if (
        !Number.isFinite(retryIntervalMs) ||
        retryIntervalMs < 1 ||
        !Number.isFinite(heartbeatIntervalMs) ||
        heartbeatIntervalMs < 1
    )
        return yield* new BackendError({
            operation: "replica.connectParent",
            kind: "InvalidConfiguration",
            message: "Parent retry and heartbeat intervals must be positive numbers.",
            retryable: false,
        });
    const error = yield* Ref.make<BackendError | undefined>(undefined);
    const childChanges = yield* child.subscribeChanges;
    const queue = yield* Queue.sliding<void>(1);
    let closed = false;
    yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
            closed = true;
        }).pipe(Effect.andThen(Queue.shutdown(queue)))
    );
    const wake = Queue.offer(queue, undefined).pipe(Effect.asVoid);
    const syncOnce = Effect.suspend(() =>
        closed
            ? Effect.fail(
                  new BackendError({
                      operation: "replica.connectParent",
                      kind: "Unavailable",
                      retryable: false,
                      message: "Parent connection is closed.",
                  })
              )
            : child.syncParent(source)
    ).pipe(
        Effect.tap(() =>
            Effect.gen(function* () {
                if (!(yield* child.pending)[0]?.failure) yield* Ref.set(error, undefined);
            })
        ),
        Effect.tapError((failure) => Ref.set(error, failure))
    );
    yield* Effect.forkScoped(
        Effect.gen(function* () {
            const span = yield* Effect.currentSpan;
            yield* superviseWatch({
                authentication: options?.authentication,
                retryDelayMs: retryIntervalMs,
                acquire: () =>
                    Effect.succeed(
                        Stream.unwrap(
                            Effect.gen(function* () {
                                yield* options?.authentication?.awaitActive ?? Effect.void;
                                const changes = yield* source.subscribeChanges;
                                span.event("replica.subscribed", yield* Clock.currentTimeNanos, {
                                    diagnostic: true,
                                });
                                // Refresh after every acquisition: events during a gap are not replayable hints.
                                yield* wake;
                                return changes;
                            })
                        )
                    ),
                onValue: () =>
                    Effect.gen(function* () {
                        span.event("replica.invalidation", yield* Clock.currentTimeNanos, {
                            diagnostic: true,
                        });
                        yield* wake;
                    }),
                onError: (failure) =>
                    Effect.gen(function* () {
                        if (failure) {
                            span.event("replica.disconnected", yield* Clock.currentTimeNanos, {
                                diagnostic: true,
                                kind: failure.kind,
                            });
                            yield* Ref.set(error, failure);
                        }
                        yield* child.reportWatchFailure(failure);
                    }),
            });
        }).pipe(
            Effect.withSpan("Replica.watchParent", { root: true, attributes: { activity: "subscription" } })
        ),
        { startImmediately: true }
    );
    yield* Effect.forkScoped(
        Stream.runForEach(childChanges, () => wake),
        { startImmediately: true }
    );
    yield* Effect.forkScoped(
        Effect.gen(function* () {
            for (;;) {
                yield* Effect.raceFirst(Queue.take(queue), Effect.sleep(heartbeatIntervalMs));
                const result = yield* Effect.result(child.refreshParent(source));
                if (result._tag === "Failure") {
                    yield* Ref.set(error, result.failure);
                    if (result.failure.retryable) {
                        yield* Effect.sleep(retryIntervalMs);
                        yield* wake;
                    }
                }
            }
        }),
        { startImmediately: true }
    );
    yield* Effect.forkScoped(
        runParentActions({
            child,
            queue: child.outboxWakeups,
            run: child.forwardParentActions(source).pipe(
                Effect.tap(() =>
                    Effect.gen(function* () {
                        if (!(yield* child.pending)[0]?.failure) yield* Ref.set(error, undefined);
                    })
                )
            ),
            onError: (failure) => Ref.set(error, failure),
            retryIntervalMs,
        }),
        { startImmediately: true }
    );
    yield* wake;
    return { syncOnce, lastError: Ref.get(error) } satisfies ParentConnection;
});
