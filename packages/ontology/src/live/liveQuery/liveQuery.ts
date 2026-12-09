import { compileQuery, isTypedQuery } from "@party-stack/ontology-spec/query";
/**
 * `LiveOntology.liveQuery`: a query document kept live, as a small store (`get`, `subscribe`,
 * `ready`) that UI bindings read with `useSyncExternalStore` and Suspense.
 *
 * Handles are shared. Asking again for the same query with the same values for the inputs it
 * reads returns the same handle, and a root query that two documents share runs once. A handle
 * stays live while anything subscribes to it, and for `retainMs` after the last subscriber leaves
 * or after it was made without one (a render that suspended, or one React threw away), so going
 * back to a screen shows its results at once.
 *
 * TanStack DB evaluates the queries today (see `compile.ts`); nothing here exposes it.
 */
import { createLiveQueryCollection } from "@tanstack/db";
import { compileLiveQuery, JOINED, UnsupportedQueryError } from "./compile.js";
import type { LiveQueryCompileEnvironment } from "./compile.js";
import type { Query, QueryDocument, QuerySelection } from "@party-stack/ontology-spec";
import type { AnyTypedQuery } from "@party-stack/ontology-spec/query";
import type { Collection } from "@tanstack/db";

export { UnsupportedQueryError };

export type LiveQueryState<T> =
    | { readonly status: "loading" }
    | { readonly status: "ready"; readonly data: T }
    | { readonly status: "error"; readonly error: unknown };

export interface LiveQuery<T> {
    /** The current state, the same object until it changes. */
    readonly get: () => LiveQueryState<T>;
    /** Calls `listener` when the state changes; returns an unsubscribe function. */
    readonly subscribe: (listener: () => void) => () => void;
    /** Settles with the first result or failure. The same promise every time, for Suspense. */
    readonly ready: Promise<T>;
}

export interface LiveQueryOptions {
    readonly inputs?: Readonly<Record<string, unknown>>;
    readonly signal?: AbortSignal;
}

export interface LiveQueryEngine {
    readonly document: (
        document: QueryDocument,
        inputs: Readonly<Record<string, unknown>>
    ) => LiveQuery<Record<string, unknown>>;
    readonly cleanup: () => Promise<void>;
}

export const LOADING = { status: "loading" } as const;

/** TanStack DB's per-row metadata, which results don't carry. */
const virtualKeys = new Set(["$collectionId", "$key", "$origin", "$hasPendingWrites", "$synced"]);
const cleaned = new WeakMap<object, unknown>();
/**
 * A result row as the query selects it: without TanStack DB's metadata, and with a to-one link
 * that reaches nothing as `undefined`. Rows TanStack DB didn't change keep their identity.
 */
function clean(value: unknown): unknown {
    if (value === null || typeof value !== "object") return value;
    const cached = cleaned.get(value);
    if (cached !== undefined || cleaned.has(value)) return cached;
    let result: unknown;
    if (Array.isArray(value)) result = value.map(clean);
    else if (Object.getPrototypeOf(value) !== Object.prototype) result = value;
    else if (JOINED in value && (value[JOINED] === undefined || value[JOINED] === null)) result = undefined;
    else
        result = Object.fromEntries(
            Object.entries(value)
                .filter(([key]) => key !== JOINED && !virtualKeys.has(key))
                .map(([key, field]) => [key, clean(field)])
        );
    cleaned.set(value, result);
    return result;
}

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
        if (!this.settled && state.status !== "loading") {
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

/** One root selection, kept live by a TanStack DB live query collection. */
class RootQuery extends LiveQueryStore<unknown> {
    private collection: Collection<any, any, any> | undefined;
    private unsubscribe: (() => void) | undefined;

    constructor(
        selection: Extract<QuerySelection, { kind: "sub" }>["value"],
        env: LiveQueryCompileEnvironment,
        retainMs: number,
        release: () => void
    ) {
        super(retainMs, release);
        const one = selection.cardinality === "one";
        try {
            const collection = createLiveQueryCollection({
                query: compileLiveQuery(selection.query, env, one ? "one" : "many"),
                startSync: true,
            });
            this.collection = collection;
            const read = () =>
                this.set({
                    status: "ready",
                    data: one ? clean(collection.toArray[0]) : collection.toArray.map(clean),
                });
            collection.toArrayWhenReady().then(
                () => {
                    if (!this.collection) return;
                    read();
                    const subscription = collection.subscribeChanges(read);
                    this.unsubscribe = () => subscription.unsubscribe();
                },
                (error: unknown) => this.set({ status: "error", error })
            );
        } catch (error) {
            this.set({ status: "error", error });
        }
    }

    override dispose() {
        super.dispose();
        this.unsubscribe?.();
        const collection = this.collection;
        this.collection = undefined;
        void collection?.cleanup();
    }
}

/** A document: its root queries, as one record by name. */
class DocumentQuery extends LiveQueryStore<Record<string, unknown>> {
    private readonly holds: (() => void)[];
    private readonly unsubscribes: (() => void)[];

    constructor(
        private readonly roots: readonly (readonly [string, RootQuery])[],
        retainMs: number,
        release: () => void
    ) {
        super(retainMs, release);
        this.holds = roots.map(([, root]) => root.hold());
        this.unsubscribes = roots.map(([, root]) => root.subscribe(() => this.read()));
        this.read();
    }

    private read() {
        const data: Record<string, unknown> = {};
        for (const [name, root] of this.roots) {
            const state = root.get();
            if (state.status !== "ready") return state.status === "error" ? this.set(state) : undefined;
            data[name] = state.data;
        }
        this.set({ status: "ready", data });
    }

    override dispose() {
        super.dispose();
        for (const off of [...this.unsubscribes, ...this.holds]) off();
    }
}

export function makeLiveQueryEngine(options: {
    readonly env: Omit<LiveQueryCompileEnvironment, "inputs">;
    /** How long a handle outlives its last subscriber. */
    readonly retainMs?: number;
}): LiveQueryEngine {
    const retainMs = options.retainMs ?? 10_000;
    const roots = new Map<string, RootQuery>();
    const documents = new Map<string, DocumentQuery>();
    const keys = new WeakMap<object, string>();
    const keyOf = (value: object) => {
        let key = keys.get(value);
        if (key === undefined) keys.set(value, (key = JSON.stringify(value)));
        return key;
    };
    const valuesOf = (query: Query, inputs: Readonly<Record<string, unknown>>) =>
        inputValuesKey(query, inputs);
    let closed = false;

    const root = (
        selection: Extract<QuerySelection, { kind: "sub" }>["value"],
        inputs: Readonly<Record<string, unknown>>
    ) => {
        const key = `${keyOf(selection.query)}|${selection.cardinality ?? "many"}|${valuesOf(selection.query, inputs)}`;
        let query = roots.get(key);
        if (!query) {
            query = new RootQuery(selection, { ...options.env, inputs }, retainMs, () => {
                roots.delete(key);
                query!.dispose();
            });
            roots.set(key, query);
        }
        return { key, query };
    };

    return {
        document: (document, inputs) => {
            if (closed) throw new Error("This LiveOntology is closed.");
            const selections = document.select.map((selection) => {
                if (selection.kind !== "sub")
                    throw new UnsupportedQueryError("A live query document selects only named queries.");
                return selection.value;
            });
            const parts = selections.map((s) => ({ name: s.name, ...root(s, inputs) }));
            // The document's identity is its roots'.
            const key = JSON.stringify(parts.map((part) => [part.name, part.key]));
            let query = documents.get(key);
            if (!query) {
                const named = parts.map((part) => [part.name, part.query] as const);
                query = new DocumentQuery(named, retainMs, () => {
                    documents.delete(key);
                    query!.dispose();
                });
                documents.set(key, query);
            }
            return query;
        },
        cleanup: async () => {
            closed = true;
            for (const query of documents.values()) query.dispose();
            for (const query of roots.values()) query.dispose();
            documents.clear();
            roots.clear();
        },
    };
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
            to = state.status === "ready" ? { status: "ready", data: map(state.data) } : state;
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
