import { BackendError, type OntologyBackendService } from "@party-stack/ontology-backend";
import { Cause, Effect, Exit, FiberMap, Pull, Queue, RcRef, Scope, Stream, Schema } from "effect";
import type { QueryDocument } from "@party-stack/ontology-spec";

// One guest activation owns all overlapping watches of one authorized adapter.
// A command grants one pull to one registration. A blocked upstream cannot
// hold up registration or cancellation of any other watch on this instance.
export type WatchCommand =
    | { kind: "start"; id: number; document: QueryDocument }
    | { kind: "pull"; id: number }
    | { kind: "stop"; id: number };
const reply = Schema.Struct({
    id: Schema.Int,
    kind: Schema.Literals(["ready", "invalidate", "reset", "end", "error"]),
});
type Reply = typeof reply.Type;
type Next = Effect.Effect<WatchCommand>;
type Session = (next: Next) => Stream.Stream<unknown, BackendError>;
const unavailable = () =>
    new BackendError({
        kind: "Unavailable",
        operation: "adapter.watch",
        message: "The adapter watch closed.",
        retryable: true,
    });
const invalid = () =>
    new BackendError({
        kind: "InvalidResponse",
        operation: "adapter.watch",
        message: "Unexpected adapter watch response.",
        retryable: false,
    });

// Runs in the guest. The adapter owns transport pooling. Host code never
// handles a registration's source rows or receives a socket from the guest.
export function guestWatches(
    backend: Pick<OntologyBackendService, "watch">,
    next: Effect.Effect<WatchCommand, unknown>
) {
    return Stream.callback<Reply, unknown>((out) =>
        Effect.gen(function* () {
            const active = yield* FiberMap.make<number>();
            const pulls = new Map<number, Queue.Queue<void>>();
            while (true) {
                const command = yield* next;
                const { id } = command;
                if (command.kind === "stop") {
                    yield* FiberMap.remove(active, id);
                    continue;
                }
                if (command.kind === "pull") {
                    const demand = pulls.get(id);
                    if (demand) Queue.offerUnsafe(demand, undefined);
                    continue;
                }
                const demand = yield* Queue.dropping<void>(1);
                pulls.set(id, demand);
                const send = (kind: Reply["kind"]) => Queue.offer(out, { id, kind });
                yield* FiberMap.run(
                    active,
                    id,
                    Effect.scoped(
                        Effect.gen(function* () {
                            const acquire = backend.watch?.(command.document);
                            if (!acquire) return yield* send("error");
                            const pull = yield* Stream.toPull(yield* acquire);
                            yield* send("ready");
                            while (true) {
                                yield* Queue.take(demand);
                                const events = yield* pull;
                                let first = true;
                                for (const event of events) {
                                    if (!first) yield* Queue.take(demand);
                                    yield* send(event === "reset" ? "reset" : "invalidate");
                                    first = false;
                                }
                            }
                        })
                    ).pipe(
                        Effect.catchCause((cause) =>
                            Cause.hasInterruptsOnly(cause)
                                ? Effect.void
                                : send(Pull.isDoneCause(cause) ? "end" : "error")
                        ),
                        Effect.ensuring(
                            Effect.sync(() => {
                                pulls.delete(id);
                            })
                        )
                    )
                );
            }
        })
    );
}

interface Pending {
    readonly response: Queue.Queue<Reply["kind"], BackendError>;
    expected: boolean;
}
const session = (run: Session, invalidate: Effect.Effect<void>) =>
    Effect.gen(function* () {
        const active = new Map<number, Pending>();
        // Each subscriber has at most one outstanding command. Withdraw a
        // queued start on cancellation so a stalled guest cannot accumulate
        // documents from callers that have already left.
        const pending = new Map<number, WatchCommand>();
        const signal = yield* Queue.dropping<void>(1);
        const submit = (command: WatchCommand) => {
            pending.set(command.id, command);
            Queue.offerUnsafe(signal, undefined);
        };
        const next = Effect.gen(function* () {
            while (true) {
                const item = pending.values().next();
                if (!item.done) {
                    pending.delete(item.value.id);
                    return item.value;
                }
                yield* Queue.take(signal);
            }
        });
        let id = 0;
        let closed: BackendError | undefined;
        const receive = (frame: Reply) =>
            Effect.gen(function* () {
                const target = active.get(frame.id);
                // A final frame can be in flight when a caller closes its watch.
                if (!target) {
                    if (frame.id > 0 && frame.id <= id) return;
                    return yield* invalid();
                }
                if (
                    pending.has(frame.id) ||
                    !target.expected ||
                    !Queue.offerUnsafe(target.response, frame.kind)
                )
                    return yield* invalid();
                target.expected = false;
            });
        yield* run(next).pipe(
            Stream.mapEffect((value) =>
                Schema.decodeUnknownEffect(reply, { onExcessProperty: "error" })(value).pipe(
                    Effect.mapError(invalid)
                )
            ),
            Stream.runForEach(receive),
            Effect.onExit((exit) =>
                Effect.gen(function* () {
                    closed = Exit.isFailure(exit)
                        ? (exit.cause.reasons.find(Cause.isFailReason)?.error ?? unavailable())
                        : unavailable();
                    // A borrower can retry immediately on error. Remove the failed
                    // session before releasing any of its pending reads.
                    if (Exit.isSuccess(exit) || !Cause.hasInterruptsOnly(exit.cause)) yield* invalidate;
                    for (const target of active.values()) yield* Queue.fail(target.response, closed);
                    pending.clear();
                    yield* Queue.shutdown(signal);
                })
            ),
            Effect.ignore,
            Effect.forkScoped
        );
        return Effect.fnUntraced(function* (document: QueryDocument) {
            const key = ++id;
            const target: Pending = {
                response: yield* Queue.dropping<Reply["kind"], BackendError>(1),
                expected: true,
            };
            active.set(key, target);
            yield* Effect.addFinalizer(() =>
                Effect.sync(() => {
                    active.delete(key);
                    if (pending.get(key)?.kind === "start") pending.delete(key);
                    else if (!closed) submit({ kind: "stop", id: key });
                    Queue.shutdownUnsafe(target.response);
                })
            );
            if (closed) return yield* closed;
            submit({ kind: "start", id: key, document });
            // Registration is a bounded request. A successful watch can stay
            // silent indefinitely, so no such deadline applies to event pulls.
            const ready = yield* Queue.take(target.response).pipe(
                Effect.timeout(30_000),
                Effect.catchTag("TimeoutError", () => Effect.fail(unavailable()))
            );
            if (ready !== "ready") return yield* ready === "error" ? unavailable() : invalid();
            return Stream.fromEffectRepeat(
                Effect.gen(function* () {
                    if (closed) return yield* closed;
                    if (!target.expected && !Queue.sizeUnsafe(target.response)) {
                        target.expected = true;
                        submit({ kind: "pull", id: key });
                    }
                    const frame = yield* Queue.take(target.response);
                    if (frame === "end") return yield* Cause.done();
                    if (frame === "error") return yield* unavailable();
                    if (frame === "ready") return yield* invalid();
                    return frame === "reset" ? ("reset" as const) : undefined;
                })
            );
        });
    });
export const watchGroup = Effect.fnUntraced(function* (run: Session) {
    // No idle retention here. The last subscriber owns socket teardown even
    // when the adapter instance itself stays warm for later calls.
    let retire: Effect.Effect<void>;
    const shared = yield* RcRef.make({
        acquire: session(
            run,
            Effect.suspend(() => retire)
        ),
    });
    retire = RcRef.invalidate(shared);
    return Effect.fnUntraced(function* (document: QueryDocument) {
        const scope = yield* Scope.fork(yield* Effect.scope);
        return yield* RcRef.get(shared).pipe(
            Effect.flatMap((start) => start(document)),
            Scope.provide(scope),
            Effect.onError(() => Scope.close(scope, Exit.void))
        );
    });
});
