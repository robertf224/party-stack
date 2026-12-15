import { BackendError } from "@party-stack/ontology-backend";
import { compileQuery, isTypedQuery } from "@party-stack/ontology-spec/query";
import { selectedProperty } from "@party-stack/ontology-spec/query/ir";
import { resolveType } from "@party-stack/ontology-spec/utils";
import { inexactAggregateIssue } from "@party-stack/ontology-storage/query";
import { Schema } from "effect";
import type { LiveOntology, LiveOntologyQueryOptions } from "../live/LiveOntology.js";
import type { OntologyIR, Query, QueryDocument } from "@party-stack/ontology-spec";
import type { AnyTypedQuery } from "@party-stack/ontology-spec/query";

type Read = (document: QueryDocument, options?: LiveOntologyQueryOptions) => Promise<Record<string, unknown>>;

/** All reads use the same scoped replica and pass through the same query and policy boundaries. */
export function makeLiveQuery(ir: OntologyIR, read: Read): LiveOntology["query"] {
    return (async (
        query: QueryDocument | AnyTypedQuery | Record<string, AnyTypedQuery>,
        settings?: LiveOntologyQueryOptions
    ) => {
        if (!isTypedQuery(query)) return read(query, settings);
        const signal = settings?.signal;
        signal?.throwIfAborted();
        let standalone = false;
        try {
            const typed = compileQuery(query, {
                decodeDistinct(group, single) {
                    standalone = single;
                    return distinctDecoder(ir, group);
                },
            });
            const result = await read(typed.document, settings);
            signal?.throwIfAborted();
            return typed.unwrap(result);
        } catch (error) {
            signal?.throwIfAborted();
            // A failed batch has no individual result to replace.
            if (standalone && error instanceof BackendError) {
                if (error.kind === "NotImplemented") return { status: "unsupported", reason: "unsupported" };
                if (
                    error.kind === "InvalidResponse" &&
                    error.issues?.some((issue) => issue.code === inexactAggregateIssue)
                )
                    return { status: "unsupported", reason: "inexact" };
            }
            throw error;
        }
    }) as LiveOntology["query"];
}

// Across transports an absent key can arrive as null or as an omitted field.
const decoder = <S extends typeof Schema.String | typeof Schema.Boolean | typeof Schema.Finite>(scalar: S) =>
    Schema.decodeUnknownOption(
        Schema.Array(Schema.Struct({ value: Schema.optional(Schema.NullOr(scalar)) })),
        { onExcessProperty: "error" }
    );
const strings = decoder(Schema.String);
const numbers = decoder(Schema.Finite);
const booleans = decoder(Schema.Boolean);

const failure = (kind: "InvalidRequest" | "InvalidResponse" | "NotImplemented", message: string) =>
    new BackendError({ operation: "query.distinct", kind, message, retryable: false });

function distinctDecoder(ir: OntologyIR, group: Query) {
    const key = group.groupBy?.keys[0];
    const columnRef = key && selectedProperty(key.expression);
    if (!columnRef || columnRef.binding !== group.from.binding || !group.from.source.objectType)
        throw failure("NotImplemented", "Distinct values require a direct property.");
    const object = ir.objectTypes.find((type) => type.name === group.from.source.objectType);
    const column = object?.properties.find((item) => item.name === columnRef.property);
    if (!column) throw failure("InvalidRequest", "Unknown object type or property.");
    let type = resolveType(ir, column.type);
    while (type.kind === "optional") type = resolveType(ir, type.value.type);
    const decode =
        type.kind === "string"
            ? strings
            : type.kind === "boolean"
              ? booleans
              : type.kind === "double" || type.kind === "float" || type.kind === "integer"
                ? numbers
                : undefined;
    if (!decode) throw failure("NotImplemented", "Distinct values require a scalar property.");
    return (rows: unknown) => {
        const decoded = decode(rows);
        if (decoded._tag === "None")
            throw failure("InvalidResponse", "Expected scalar groups for the requested property.");
        return decoded.value;
    };
}
