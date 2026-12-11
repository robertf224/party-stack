"use client";
/**
 * React bindings for `LiveOntology.liveQuery` handles.
 *
 * Make the handle in render (`ontology.liveQuery(query, { inputs })`): asking again for the same
 * query and input values returns the same handle, and a handle made by a render that suspended or
 * was thrown away is released on its own after a few seconds.
 *
 * When inputs change, the new handle starts loading. Both hooks keep showing the previous
 * handle's data, marked `stale`, until the new one is ready, instead of suspending again or
 * showing nothing: typing in a search box doesn't flash a fallback. (`useSyncExternalStore`
 * updates can't be transitions, so `useDeferredValue` alone wouldn't keep the old screen.)
 */
import { use, useState, useSyncExternalStore } from "react";
import type { LiveQuery, LiveQueryState } from "@party-stack/ontology";

export type LiveQueryResult<T> =
    | { readonly status: "loading"; readonly data?: undefined; readonly stale: false }
    /** Some roots of a multi-root document are complete; `pending` names the rest. */
    | {
          readonly status: "partial";
          readonly data: T;
          readonly pending: readonly string[];
          readonly stale: false;
      }
    | { readonly status: "ready"; readonly data: T; readonly stale: boolean }
    | { readonly status: "error"; readonly error: unknown; readonly data?: undefined; readonly stale: false };

/** A handle's state, without suspending; previous data stays while new inputs load. A document
 * whose roots answer at different times is `partial` until all of them are complete. */
export function useLiveQueryState<T>(query: LiveQuery<T>): LiveQueryResult<T> {
    return useWithPrevious(useSyncExternalStore(query.subscribe, query.get, query.get));
}

/**
 * A handle's data. Suspends until its first complete result, and throws its error to the nearest error
 * boundary; previous data stays, marked `stale`, while new inputs load.
 */
export function useLiveQuery<T>(query: LiveQuery<T>): { readonly data: T; readonly stale: boolean } {
    const result = useLiveQueryState(query);
    if (result.status === "error") throw result.error;
    if (result.status === "ready") return { data: result.data, stale: result.stale };
    // Not subscribed while suspended: the handle keeps itself alive for its retention.
    return { data: use(query.ready), stale: false };
}

function useWithPrevious<T>(state: LiveQueryState<T>): LiveQueryResult<T> {
    // Derived state: remembered during render, so it needs no effect and never lags a commit.
    const [previous, setPrevious] = useState<{ readonly data: T } | undefined>(undefined);
    if (state.status === "ready") {
        if (previous?.data !== state.data) setPrevious({ data: state.data });
        return { status: "ready", data: state.data, stale: false };
    }
    if ((state.status === "loading" || state.status === "partial") && previous)
        return { status: "ready", data: previous.data, stale: true };
    if (state.status === "partial")
        return { status: "partial", data: state.data, pending: state.pending, stale: false };
    return state.status === "error"
        ? { status: "error", error: state.error, stale: false }
        : { status: "loading", stale: false };
}
