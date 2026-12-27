import { compileQuery, type AnyTypedQuery, type QueryResult } from "@party-stack/ontology-spec/query";
import { createContext, useContext, useSyncExternalStore } from "react";
import type {
    LiveQuerySnapshot,
    LiveTypedOptions,
    OntologyReplica,
    OntologyDefinition,
} from "@party-stack/ontology";

// Only the public catalog opts in. This cache lives for one render and contains
// visible query answers, never backend credentials or replica coverage proofs.
type Snapshot = LiveQuerySnapshot<unknown>;
export type Hydration = [string, Snapshot][];
const loading = { status: "loading" } as const;
interface PageHandle {
    rendered: () => Snapshot;
    snapshot: () => Snapshot;
    subscribe: (notify: () => void) => () => void;
}
export function page<O extends OntologyDefinition>(view: OntologyReplica<O>, seed?: Hydration) {
    const snapshots = new Map(seed);
    const hydrating = new Map<string, PageHandle>();
    const pending = new Map<string, Promise<void>>();
    const handle = <Q extends AnyTypedQuery>(query: Q, ...settings: LiveTypedOptions<Q>) => {
        const { document } = compileQuery(query, { ir: view.ir });
        const key = JSON.stringify([document, settings]);
        const existing = hydrating.get(key);
        if (existing) return existing;
        const live = view.liveQuery(query, ...settings);
        const rendered = (): Snapshot => {
            const saved = snapshots.get(key);
            if (saved) return saved;
            if (seed) return loading;
            let read = pending.get(key);
            if (!read) {
                read = view.query(query, ...settings).then(
                    (data) => {
                        snapshots.set(key, { status: "ready", data, completeness: "complete" });
                    },
                    (error) => {
                        snapshots.set(key, { status: "error", error });
                    }
                );
                pending.set(key, read);
            }
            throw read;
        };
        const initial = seed && snapshots.get(key);
        if (!initial) return { subscribe: live.subscribe, rendered, snapshot: live.getSnapshot };
        // Server snapshots must stay immutable for siblings hydrating later.
        // The live store may use that answer only until its first delivery.
        let fallback = initial;
        const retire = () => {
            if (live.getSnapshot().status !== "loading") fallback = loading;
        };
        const binding: PageHandle = {
            rendered,
            subscribe: (notify) => {
                const stop = live.subscribe(() => {
                    retire();
                    notify();
                });
                retire();
                return stop;
            },
            snapshot: () => {
                const current = live.getSnapshot();
                return current.status === "loading" ? fallback : current;
            },
        };
        hydrating.set(key, binding);
        return binding;
    };
    return { handle, dehydrate: (): Hydration => Array.from(snapshots) };
}
export const Page = createContext<ReturnType<typeof page> | null>(null);
export function usePageQuery<Q extends AnyTypedQuery>(query: Q, ...settings: LiveTypedOptions<Q>) {
    const binding = useContext(Page);
    if (!binding) throw new Error("A page needs an ontology binding.");
    const handle = binding.handle(query, ...settings);
    const value = useSyncExternalStore(handle.subscribe, handle.snapshot, handle.rendered);
    if (value.status === "error") throw value.error;
    return value.status === "ready" ? (value.data as QueryResult<Q>) : undefined;
}

export function encodePage(hydration: Hydration) {
    // HTML parses script end tags even in non-executable JSON.
    return JSON.stringify(hydration).replaceAll("<", "\\u003c");
}
