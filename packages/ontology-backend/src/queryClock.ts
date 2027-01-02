import { Clock, Deferred, Effect, FiberHandle, Queue, Stream } from "effect";
import { BackendError } from "./errors.js";
import { queryMaterializer, type LiveQueryBatch } from "./queryChanges.js";
import { sameProgress, type QueryProgress } from "./queryProgress.js";
import type { QueryDocument } from "@party-stack/ontology-spec";
import type { TemporalQueryPlan } from "@party-stack/ontology-spec/query/ir";

/** Host timers can wrap or fire immediately for durations over 2^31-1 ms.
 * Recheck wall time on delivery, including after a suspended tab resumes. */
export const waitForQueryBoundary = Effect.fnUntraced(function* (at: number) {
    for (;;) {
        const remaining = at - (yield* Clock.currentTimeMillis);
        if (remaining <= 0) return;
        yield* Effect.sleep(Math.min(remaining, 2_147_483_647));
    }
});

/** Keep a provider's live plan (including native deltas) until the bound
 * instant changes the answer. Only the one-row head per timestamp needs
 * materializing. A new plan starts with a fresh proof and a reset. */
export function observeClock(
    plan: TemporalQueryPlan,
    open: (query: QueryDocument) => Stream.Stream<LiveQueryBatch, BackendError>
) {
    return Stream.callback<LiveQueryBatch, BackendError>(
        (queue) =>
            Effect.forever(
                Effect.scoped(
                    Effect.gen(function* () {
                        const at = yield* Clock.currentTimeMillis;
                        const crossed = yield* Deferred.make<void>();
                        const timer = yield* FiberHandle.make();
                        const heads = queryMaterializer();
                        let current: number | undefined;
                        let previous: QueryProgress | undefined;
                        const consume = Stream.runForEach(open(plan.at(at)), (batch) =>
                            Effect.gen(function* () {
                                const entries = Object.entries(batch.roots);
                                const hidden = entries.filter(([key]) => plan.heads.has(key));
                                if (batch.reset || hidden.length) {
                                    const boundary = yield* Effect.try({
                                        try: () => {
                                            heads.apply({
                                                reset: batch.reset,
                                                roots: Object.fromEntries(hidden),
                                            });
                                            return plan.unpack(heads.read(), at).next;
                                        },
                                        catch: () =>
                                            new BackendError({
                                                operation: "liveQuery",
                                                kind: "InvalidResponse",
                                                retryable: false,
                                                message: "Invalid next timestamp in a live query.",
                                            }),
                                    });
                                    if (current !== boundary) {
                                        current = boundary;
                                        if (boundary === undefined) yield* FiberHandle.clear(timer);
                                        else
                                            yield* FiberHandle.run(
                                                timer,
                                                waitForQueryBoundary(boundary).pipe(
                                                    Effect.andThen(Deferred.succeed(crossed, undefined))
                                                )
                                            );
                                    }
                                }
                                const roots = entries.filter(([key]) => !plan.heads.has(key));
                                if (batch.reset || roots.length || !sameProgress(previous, batch))
                                    yield* Queue.offer(queue, { ...batch, roots: Object.fromEntries(roots) });
                                previous = batch;
                            })
                        );
                        // The provider stream fails on unexpected closure. Expiring this
                        // instant cancels the old subscription before acquiring another.
                        yield* Effect.raceFirst(consume, Deferred.await(crossed));
                    })
                )
            ),
        { bufferSize: 1 }
    );
}
