import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { PerformanceSpan } from "./traceWaterfall.js";
import type { OntologyReplica } from "@party-stack/ontology";

export type Diagnostics = NonNullable<OntologyReplica["diagnostics"]>;
export type Status = NonNullable<ReturnType<Diagnostics["replica"]["getSnapshot"]>["status"]>;
export type Demand = Status["demands"][number];
export type Load = Status["loads"][number];
const empty = {};
const noSnapshot = () => empty;
const emptySpans: readonly PerformanceSpan[] = [];
const noSpans = () => emptySpans;
const noSubscription = () => () => undefined;
export function useReplicaStatus(diagnostics?: Diagnostics) {
    const store = diagnostics?.replica;
    return useSyncExternalStore(
        store?.subscribe ?? noSubscription,
        store?.getSnapshot ?? noSnapshot,
        noSnapshot
    ) as ReturnType<Diagnostics["replica"]["getSnapshot"]>;
}
export type Usage = Awaited<ReturnType<OntologyReplica["system"]["functions"]["replicaUsage"]>>;
/**
 * What a replica stores and has room for. `measure` runs when `source` changes and again on
 * `refresh`, never continuously: measuring reads sizes from storage.
 */
export function useReplicaUsage(source: unknown, measure: () => Promise<Usage>) {
    const [state, setState] = useState<{ usage?: Usage; error?: string; measuring: boolean }>({
        measuring: true,
    });
    const [request, setRequest] = useState(0);
    const latest = useRef(measure);
    latest.current = measure;
    useEffect(() => {
        let current = true;
        setState((previous) => ({ ...previous, measuring: true }));
        latest.current().then(
            (usage) => current && setState({ usage, measuring: false }),
            (error: unknown) =>
                current &&
                setState({
                    error: error instanceof Error ? error.message : "Storage information unavailable.",
                    measuring: false,
                })
        );
        return () => {
            current = false;
        };
    }, [source, request]);
    return { ...state, refresh: () => setRequest((value) => value + 1) };
}
export function useTraceSpans(store?: OntologyReplica["traces"]) {
    return useSyncExternalStore(store?.subscribe ?? noSubscription, store?.getSnapshot ?? noSpans, noSpans);
}
export function diagnosticTargets(diagnostics?: Diagnostics) {
    const targets: { label: string; value: Diagnostics }[] = [];
    for (let node = diagnostics; node; node = node.parent) {
        if (targets.some((target) => target.value === node)) break;
        const label = !targets.length ? "This tab" : (node.location ?? node.label ?? "Host");
        targets.push({ label, value: node });
    }
    return targets;
}
export const ms = (value: number) =>
    value < 1 ? `${(value * 1000).toFixed(0)} µs` : `${value.toFixed(1)} ms`;
