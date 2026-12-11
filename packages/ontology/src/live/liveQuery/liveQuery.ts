/**
 * `LiveOntology.liveQuery`: a query document kept live, as a small store (`get`, `subscribe`,
 * `ready`) that UI bindings read with `useSyncExternalStore` and Suspense.
 *
 * The replica keeps the document live (`ReplicaService.watchQuery`), evaluating it over its own
 * store; an app's child replica asks the replica it syncs from (a worker's) for the document's
 * subsets in one request and syncs their rows. Each result is shared with the previous one, so
 * rows that didn't change keep their identity.
 *
 * A document with several roots can be `partial`: the replica answered some roots from its own
 * rows while others still sync. A UI shows the complete roots at once and waits on the rest.
 *
 * Handles are shared. Asking again for the same document with the same values for the inputs
 * it reads returns the same handle. A handle stays live while anything subscribes to it, and for
 * `retainMs` after the last subscriber leaves or after it was made without one (a render that
 * suspended, or one React threw away), so going back to a screen shows its results at once.
 */
import { compileQuery, isTypedQuery } from "@party-stack/ontology-spec/query";
import type { QueryDocument } from "@party-stack/ontology-spec";
import type { AnyTypedQuery } from "@party-stack/ontology-spec/query";

export type LiveQueryState<T> =
    | { readonly status: "loading" }
    /** Some roots are complete; `pending` names the ones still syncing, which hold what's local. */
    | { readonly status: "partial"; readonly data: T; readonly pending: readonly string[] }
    | { readonly status: "ready"; readonly data: T }
    | { readonly status: "error"; readonly error: unknown };

export interface LiveQuery<T> {
    /** The current state, the same object until it changes. */
    readonly get: () => LiveQueryState<T>;
    /** Calls `listener` when the state changes; returns an unsubscribe function. */
    readonly subscribe: (listener: () => void) => () => void;
    /** Settles with the first complete result or failure. The same promise every time, for Suspense. */
    readonly ready: Promise<T>;
}

export interface LiveQueryEngine {
    readonly document: (
        document: QueryDocument,
        inputs: Readonly<Record<string, unknown>>
    ) => LiveQuery<Record<string, unknown>>;
    readonly cleanup: () => Promise<void>;
}

/** Keeps a document live: calls `value` with each result and `error` on failure; returns a stop function. */
export type WatchDocument = (
    document: QueryDocument,
    inputs: Readonly<Record<string, unknown>>,
    on: {
        readonly value: (value: Record<string, unknown>, pending: readonly string[]) => void;
        readonly error: (error: unknown) => void;
    }
) => () => void;

export const LOADING = { status: "loading" } as const;

/** The input names a query reads. */
export function inputsOf(value: unknown, into = new Set<string>()): Set<string> {
    if (Array.isArray(value)) for (const item of value) inputsOf(item, into);
    else if (value && typeof value === "object") {
        const node = value as { kind?: unknown; value?: { name?: unknown } };
        if (node.kind === "inputReference" && typeof node.value?.name === "string") into.add(node.value.name);
        for (const child of Object.values(value)) inputsOf(child, into);
    }
    return into;
}

/** A store over listeners and a state, with a lifetime that subscribers extend. */
export abstract class LiveQueryStore<T> implements LiveQuery<T> {
    private listeners = new Set<() => void>();
    private timer: ReturnType<typeof setTimeout> | undefined;
    protected state: LiveQueryState<T> = LOADING;
    readonly ready: Promise<T>;
    private settle!: { resolve: (value: T) => void; reject: (error: unknown) => void };
    private settled = false;

    constructor(
        private readonly retainMs: number,
        private readonly release: () => void
    ) {
        this.ready = new Promise<T>((resolve, reject) => (this.settle = { resolve, reject }));
        // A failure is also read from `get`; don't report it as unhandled.
        this.ready.catch(() => {});
        this.schedule();
    }

    readonly get = () => this.state;

    readonly subscribe = (listener: () => void) => {
        this.listeners.add(listener);
        clearTimeout(this.timer);
        this.timer = undefined;
        return () => {
            if (this.listeners.delete(listener) && this.listeners.size === 0) this.schedule();
        };
    };

    /** Keeps this store from being released (a dependent store holds it). */
    hold() {
        return this.subscribe(() => {});
    }

    protected set(state: LiveQueryState<T>) {
        if (state === this.state) return;
        this.state = state;
        if (!this.settled && state.status !== "loading" && state.status !== "partial") {
            this.settled = true;
            if (state.status === "ready") this.settle.resolve(state.data);
            else this.settle.reject(state.error);
        }
        for (const listener of this.listeners) listener();
    }

    private schedule() {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => {
            if (this.listeners.size === 0) this.release();
        }, this.retainMs);
    }

    dispose() {
        clearTimeout(this.timer);
        this.listeners.clear();
    }
}

/** One document, kept live by the replica. */
class WatchedQuery extends LiveQueryStore<Record<string, unknown>> {
    private readonly stop: () => void;

    constructor(
        document: QueryDocument,
        inputs: Readonly<Record<string, unknown>>,
        watch: WatchDocument,
        retainMs: number,
        release: () => void
    ) {
        super(retainMs, release);
        this.stop = watch(document, inputs, {
            value: (value, pending) => {
                const previous = this.get();
                const data = shareResult(
                    previous.status === "ready" || previous.status === "partial" ? previous.data : undefined,
                    value
                ) as Record<string, unknown>;
                this.set(pending.length ? { status: "partial", data, pending } : { status: "ready", data });
            },
            error: (error) => this.set({ status: "error", error }),
        });
    }

    override dispose() {
        super.dispose();
        this.stop();
    }
}

export function makeLiveQueryEngine(options: {
    readonly watch: WatchDocument;
    /** How long a handle outlives its last subscriber. */
    readonly retainMs?: number;
}): LiveQueryEngine {
    const retainMs = options.retainMs ?? 10_000;
    const handles = new Map<string, WatchedQuery>();
    const keys = new WeakMap<object, string>();
    let closed = false;
    return {
        document: (document, inputs) => {
            if (closed) throw new Error("This LiveOntology is closed.");
            let documentKey = keys.get(document);
            if (documentKey === undefined) keys.set(document, (documentKey = JSON.stringify(document)));
            const key = `${documentKey}|${inputValuesKey(document, inputs)}`;
            let handle = handles.get(key);
            if (!handle) {
                handle = new WatchedQuery(document, inputs, options.watch, retainMs, () => {
                    handles.delete(key);
                    handle!.dispose();
                });
                handles.set(key, handle);
            }
            return handle;
        },
        cleanup: async () => {
            closed = true;
            for (const handle of handles.values()) handle.dispose();
            handles.clear();
        },
    };
}

/** Reuses the parts of `previous` that equal `next`, so unchanged rows keep their identity. */
export function shareResult(previous: unknown, next: unknown): unknown {
    if (previous === next || typeof next !== "object" || next === null) return next;
    if (typeof previous !== "object" || previous === null) return next;
    if (Array.isArray(next)) {
        if (!Array.isArray(previous)) return next;
        // Rows usually keep their place; when they move, find them by value.
        let byValue: Map<string, unknown> | undefined;
        const result = next.map((item, index) => {
            const shared = shareResult(previous[index], item);
            if (shared === previous[index] || typeof item !== "object" || item === null) return shared;
            byValue ??= new Map(previous.map((old) => [JSON.stringify(old), old]));
            return byValue.get(JSON.stringify(item)) ?? shared;
        });
        return result.length === previous.length && result.every((item, i) => item === previous[i])
            ? previous
            : result;
    }
    // Plain records only (decoded protocol values may have no prototype); other objects are values.
    const prototype = Object.getPrototypeOf(next) as unknown;
    if (Array.isArray(previous) || (prototype !== Object.prototype && prototype !== null)) return next;
    const keys = Object.keys(next);
    let same = keys.length === Object.keys(previous).length;
    const result: Record<string, unknown> = {};
    for (const key of keys) {
        const value = shareResult(
            (previous as Record<string, unknown>)[key],
            (next as Record<string, unknown>)[key]
        );
        result[key] = value;
        if (value !== (previous as Record<string, unknown>)[key]) same = false;
    }
    return same ? previous : result;
}

const mapped = new WeakMap<LiveQuery<unknown>, Map<string, LiveQuery<unknown>>>();

/**
 * A handle whose results are `map` of `source`'s, computed once per source state. Handles with
 * the same source and `kind` are the same handle, so `map` must depend only on `kind`.
 */
export function mapLiveQuery<A, B>(source: LiveQuery<A>, kind: string, map: (value: A) => B): LiveQuery<B> {
    let byKind = mapped.get(source as LiveQuery<unknown>);
    if (!byKind) mapped.set(source as LiveQuery<unknown>, (byKind = new Map()));
    const existing = byKind.get(kind);
    if (existing) return existing as LiveQuery<B>;
    let from: LiveQueryState<A> | undefined;
    let to: LiveQueryState<B> = LOADING;
    const get = (): LiveQueryState<B> => {
        const state = source.get();
        if (state !== from) {
            from = state;
            to =
                state.status === "ready"
                    ? { status: "ready", data: map(state.data) }
                    : state.status === "partial"
                      ? { status: "partial", data: map(state.data), pending: state.pending }
                      : state;
        }
        return to;
    };
    // The same data `get` gives, so a render that waited for `ready` sees what it later reads.
    const ready = source.ready.then(() => {
        const state = get();
        if (state.status !== "ready") throw new Error("A settled live query lost its data.");
        return state.data;
    });
    const handle: LiveQuery<B> = { get, subscribe: source.subscribe, ready };
    handle.ready.catch(() => {});
    byKind.set(kind, handle as LiveQuery<unknown>);
    return handle;
}

/** The key of a query's values for the inputs it reads. */
export const inputValuesKey = (query: unknown, inputs: Readonly<Record<string, unknown>>) =>
    JSON.stringify([...inputsOf(query)].sort().map((name) => [name, inputs[name] ?? null]));

/**
 * `LiveOntology.liveQuery` over a function that keeps a query document live: typed queries are
 * compiled once per query object, and their results unwrapped once per state.
 */
export function makeLiveQuery(
    document: (
        document: QueryDocument,
        inputs: Readonly<Record<string, unknown>>
    ) => LiveQuery<Record<string, unknown>>
) {
    const typedDocuments = new WeakMap<object, ReturnType<typeof compileQuery>>();
    return (
        query: QueryDocument | AnyTypedQuery | Readonly<Record<string, AnyTypedQuery>>,
        settings?: { readonly inputs?: Readonly<Record<string, unknown>> }
    ): LiveQuery<unknown> => {
        if (!isTypedQuery(query)) return document(query as QueryDocument, settings?.inputs ?? {});
        let typed = typedDocuments.get(query);
        if (!typed) typedDocuments.set(query, (typed = compileQuery(query)));
        // A record of typed queries is a plain object; a single one is a builder.
        const kind = Object.getPrototypeOf(query) === Object.prototype ? "record" : "single";
        return mapLiveQuery(document(typed.document, settings?.inputs ?? {}), kind, typed.unwrap);
    };
}
