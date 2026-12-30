import { Semaphore, type Effect } from "effect";

/** Local capacity for finite upstream requests made by replicas. Reuse one
 * budget across bindings which consume the same transport pool. This is
 * process state, never part of an RPC description or the replicated data. */
export interface RequestBudget {
    readonly concurrency: number;
    readonly run: <A, E, R>(request: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
    /** Admit a write before starting its timeout. A read-through cache
     * forwards writes to this same queue even though reads may hit locally. */
    readonly dispatch: RequestBudget["run"];
    /** Limit speculative refreshes before admission so foreground work has
     * room. The actual I/O still uses run, like any other request. */
    readonly background: RequestBudget["run"];
}

export function requestBudget(concurrency = 6): RequestBudget {
    if (!Number.isSafeInteger(concurrency) || concurrency < 1)
        throw new RangeError("Request concurrency must be a positive integer.");
    const all = Semaphore.makeUnsafe(concurrency);
    const refresh = Semaphore.makeUnsafe(Math.max(1, concurrency - 1));
    const run: RequestBudget["run"] = (effect) => all.withPermit(effect);
    return {
        concurrency,
        run,
        dispatch: run,
        background: (effect) => refresh.withPermit(effect),
    };
}
