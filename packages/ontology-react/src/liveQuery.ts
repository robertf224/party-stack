"use client";
import {
    useCallback,
    useContext,
    useEffect,
    useMemo,
    useState,
    useSyncExternalStore,
    useTransition,
} from "react";
import { OntologyContext } from "./context.js";
import { QueryResourcesContext } from "./queryResources.js";
import type {
    FragmentField,
    FragmentOptions,
    FragmentRef,
    ListFragmentRef,
    FragmentRows,
    LiveQuery,
    LiveQueryOptions,
    LiveQuerySnapshot,
    LiveTypedOptions,
    QueryDocument,
} from "@party-stack/ontology";
import type { AnyTypedQuery, QueryResult } from "@party-stack/ontology/query";

type Typed = AnyTypedQuery | Readonly<Record<string, AnyTypedQuery>>;
type Input = Typed | QueryDocument | LiveQuery<unknown>;
type Ready<A> = Extract<LiveQuerySnapshot<A>, { status: "ready" }>;
const serverPending = new Promise<void>(() => {});

function handle(value: Input): value is LiveQuery<unknown> {
    return (
        "getSnapshot" in value &&
        typeof value.getSnapshot === "function" &&
        "subscribe" in value &&
        typeof value.subscribe === "function"
    );
}

function useHandle(input: Input, options?: LiveQueryOptions) {
    const ontology = useContext(OntologyContext);
    if (handle(input)) return input;
    if (!ontology) throw new Error("Provide an OntologyProvider or pass a live query handle.");
    // Both public overloads call the same implementation. The SDK shares the
    // handle by document, inputs and options within this one ontology view.
    const open = ontology.liveQuery as (
        document: Typed | QueryDocument,
        options?: LiveQueryOptions
    ) => LiveQuery<unknown>;
    return open(input, options);
}

/** Strict Mode replays effects immediately. Silence the old listener at
 * unmount and release the underlying demand after that replay. */
function listen(query: LiveQuery<unknown>, notify: () => void) {
    let active = true;
    const stop = query.subscribe(() => {
        if (active) notify();
    });
    return () => {
        active = false;
        queueMicrotask(stop);
    };
}

/** Subscribe on commit and return loading, ready (with completeness), or error.
 * Passing an existing handle also works outside a provider. */
export function useLiveQuery<A>(query: LiveQuery<A>): LiveQuerySnapshot<A>;
export function useLiveQuery<const Q extends AnyTypedQuery, const K extends FragmentField<Q>>(
    query: Q,
    options: FragmentOptions<Q, K>
): LiveQuerySnapshot<FragmentRows<Q, K>>;
export function useLiveQuery<const Q extends Typed>(
    query: Q,
    ...options: LiveTypedOptions<Q>
): LiveQuerySnapshot<QueryResult<Q>>;
export function useLiveQuery(
    document: QueryDocument,
    options?: LiveQueryOptions
): LiveQuerySnapshot<Record<string, unknown>>;
export function useLiveQuery(input: Input, options?: LiveQueryOptions): LiveQuerySnapshot<unknown> {
    const query = useHandle(input, options);
    const subscribe = useCallback((notify: () => void) => listen(query, notify), [query]);
    return useSyncExternalStore(subscribe, query.getSnapshot, query.getSnapshot);
}

/** Suspend for the requested first answer. Further changes, including a
 * temporarily weaker coverage proof, are part of the same visible result. */
export function useLiveSuspenseQuery<A>(query: LiveQuery<A>): Ready<A>;
export function useLiveSuspenseQuery<const Q extends AnyTypedQuery, const K extends FragmentField<Q>>(
    query: Q,
    options: FragmentOptions<Q, K>
): Ready<FragmentRows<Q, K>>;
export function useLiveSuspenseQuery<const Q extends Typed>(
    query: Q,
    ...options: LiveTypedOptions<Q>
): Ready<QueryResult<Q>>;
export function useLiveSuspenseQuery(
    document: QueryDocument,
    options?: LiveQueryOptions
): Ready<Record<string, unknown>>;
export function useLiveSuspenseQuery(input: Input, options?: LiveQueryOptions): Ready<unknown> {
    return useReady(useHandle(input, options))!;
}

function useReady<A>(query: LiveQuery<A> | undefined): Ready<A> | undefined {
    const resources = useContext(QueryResourcesContext);
    const [slot] = useState(() => ({}));
    useEffect(() => resources?.mount(slot), [resources, slot]);
    const subscribe = useCallback(
        (notify: () => void) => {
            if (!query) return () => {};
            const stop = listen(query, notify);
            resources?.claim(slot, query);
            return stop;
        },
        [query, resources, slot]
    );
    const result = useSyncExternalStore(subscribe, query?.getSnapshot ?? empty, query?.getSnapshot ?? empty);
    if (!result || !query) return;
    if (result.status === "error") throw result.error;
    if (result.status === "ready") return result;
    if (typeof window === "undefined") throw serverPending;
    if (!resources)
        throw new Error("useLiveSuspenseQuery requires an OntologyProvider to own pending reads.");
    throw resources.wait(slot, query);
}
/** Read just one masked selection. Its parent owns the query and the
 * reference is stable across edits, including when siblings move. */
export function useFragment<T>(ref: FragmentRef<T>) {
    return useSyncExternalStore(ref.subscribe, ref.getSnapshot, ref.getSnapshot);
}

const idle = () => () => {};
const empty = () => undefined;

/** Read an included list without another lease. Asking for a larger limit
 * opens the identical branch as a root just for this parent. Keep the old
 * page subscribed and visible until the transition can reveal the next one.
 * A full page means another page is possible, not that it must exist. */
export function useListFragment<T>(ref: ListFragmentRef<T>, options?: { readonly pageSize?: number }) {
    const [expanded, setExpanded] = useState<{ ref: ListFragmentRef<T>; limit: number }>();
    const [isFetchingNextPage, grow] = useTransition();
    const limit = expanded?.ref === ref ? expanded.limit : undefined;
    const pageSize = options?.pageSize ?? ref.initialLimit;
    if (pageSize !== undefined && (!Number.isSafeInteger(pageSize) || pageSize < 1))
        throw new RangeError("pageSize must be a positive integer.");
    const wider = useMemo(() => (limit === undefined ? undefined : ref.withLimit(limit)), [ref, limit]);
    const preview = useSyncExternalStore(wider ? idle : ref.subscribe, ref.getSnapshot, ref.getSnapshot);
    const page = useReady(wider);
    const data = page?.data ?? preview.data;
    const count = limit ?? ref.initialLimit;
    const hasNextPage = count !== undefined && data.length === count;
    const fetchNextPage = useCallback(() => {
        if (isFetchingNextPage || !hasNextPage || !pageSize || count === undefined) return;
        grow(() => setExpanded({ ref, limit: count + pageSize }));
    }, [isFetchingNextPage, hasNextPage, ref, count, pageSize]);
    return { data, hasNextPage, isFetchingNextPage, fetchNextPage };
}
