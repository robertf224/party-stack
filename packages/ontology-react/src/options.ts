import { useMemo } from "react";
import type { CreateOntologyReplicaOpts } from "@party-stack/ontology";

export type OntologyViewOptions = Omit<CreateOntologyReplicaOpts, "ir" | "backend" | "client" | "ontology">;

/** Primitive JSX props can change independently without reopening the view on
 * every parent render. Object-valued construction inputs retain normal identity semantics.
 */
export function useViewOptions({
    id,
    live,
    platform,
    writes,
    demand,
    cache,
    hydrate,
    traceRecording,
    context,
    authentication,
    label,
    parent,
    onDefinitionChange,
    maxOverfetchFactor,
    maxUnboundedRows,
}: OntologyViewOptions) {
    return useMemo(() => {
        const values = {
            id,
            live,
            platform,
            writes,
            demand,
            cache,
            hydrate,
            traceRecording,
            context,
            authentication,
            label,
            parent,
            onDefinitionChange,
            maxOverfetchFactor,
            maxUnboundedRows,
        } satisfies Record<keyof OntologyViewOptions, unknown>;
        return Object.fromEntries(
            Object.entries(values).filter(([, value]) => value !== undefined)
        ) as OntologyViewOptions;
    }, [
        id,
        live,
        platform,
        writes,
        demand,
        cache,
        hydrate,
        traceRecording,
        context,
        authentication,
        label,
        parent,
        onDefinitionChange,
        maxOverfetchFactor,
        maxUnboundedRows,
    ]);
}
