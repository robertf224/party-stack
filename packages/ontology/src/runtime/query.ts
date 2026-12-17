import { BackendError } from "@party-stack/ontology-backend";
import { compileQuery, isTypedQuery } from "@party-stack/ontology-spec/query";
import type { LiveOntology, LiveOntologyQueryOptions } from "../live/LiveOntology.js";
import type { OntologyIR, QueryDocument } from "@party-stack/ontology-spec";
import type { AnyTypedQuery } from "@party-stack/ontology-spec/query";

type Read = (document: QueryDocument, options?: LiveOntologyQueryOptions) => Promise<Record<string, unknown>>;

/** Runs typed queries and Query IR documents through one read, so they share its query and policy boundaries. */
export function makeLiveQuery(ir: OntologyIR, read: Read): LiveOntology["query"] {
    return (async (
        query: QueryDocument | AnyTypedQuery | Record<string, AnyTypedQuery>,
        settings?: LiveOntologyQueryOptions
    ) => {
        if (!isTypedQuery(query)) return read(query, settings);
        const signal = settings?.signal;
        signal?.throwIfAborted();
        const typed = compileQuery(query, { ir });
        const result = await read(typed.document, settings);
        signal?.throwIfAborted();
        try {
            return typed.unwrap(result);
        } catch (cause) {
            // The result doesn't have the shape its document selects, such as a distinct
            // group that holds something other than one scalar value.
            throw new BackendError({
                operation: "query",
                kind: "InvalidResponse",
                message: cause instanceof Error ? cause.message : "The query result has an unexpected shape.",
                retryable: false,
                cause,
            });
        }
    }) as LiveOntology["query"];
}
