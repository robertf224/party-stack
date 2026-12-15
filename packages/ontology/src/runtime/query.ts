import { BackendError } from "@party-stack/ontology-backend";
import { compileQuery, isTypedQuery } from "@party-stack/ontology-spec/query";
import { selectedProperty } from "@party-stack/ontology-spec/query/ir";
import { resolveType } from "@party-stack/ontology-spec/utils";
import { inexactAggregateIssue } from "@party-stack/ontology-storage/query";
import { Schema } from "effect";
import type { LiveOntology, LiveOntologyQueryOptions } from "../live/LiveOntology.js";
import type { OntologyIR, QueryDocument } from "@party-stack/ontology-spec";
import type { AnyTypedQuery, DistinctQuery, DistinctValuesResult } from "@party-stack/ontology-spec/query";

type Read = (document: QueryDocument, options?: LiveOntologyQueryOptions) => Promise<Record<string, unknown>>;

/** All reads use the same scoped replica and pass through the same query and policy boundaries. */
export function makeLiveQuery(ir: OntologyIR, read: Read): LiveOntology["query"] {
    return (async (
        query: QueryDocument | AnyTypedQuery | Record<string, AnyTypedQuery> | DistinctQuery,
        settings?: LiveOntologyQueryOptions
    ) => {
        if (isTypedQuery(query)) {
            const typed = compileQuery(query);
            return typed.unwrap(await read(typed.document, settings));
        }
        return "kind" in query ? readDistinct(ir, query, read, settings) : read(query, settings);
    }) as LiveOntology["query"];
}

// Across transports an absent key can arrive as null or as an omitted field.
const decoder = <S extends typeof Schema.String | typeof Schema.Boolean | typeof Schema.Finite>(scalar: S) =>
    Schema.decodeUnknownOption(
        Schema.Struct({
            groups: Schema.Array(Schema.Struct({ value: Schema.optional(Schema.NullOr(scalar)) })),
        }),
        { onExcessProperty: "error" }
    );
const strings = decoder(Schema.String);
const numbers = decoder(Schema.Finite);
const booleans = decoder(Schema.Boolean);

const unsupported = { status: "unsupported", reason: "unsupported" } as const;
const failure = (kind: "InvalidRequest" | "InvalidResponse", message: string) =>
    new BackendError({ operation: "query.distinct", kind, message, retryable: false });

async function readDistinct(
    ir: OntologyIR,
    { groups: query, limit }: DistinctQuery,
    read: Read,
    settings?: LiveOntologyQueryOptions
): Promise<DistinctValuesResult> {
    const signal = settings?.signal;
    signal?.throwIfAborted();
    const { document } = compileQuery({ groups: query });
    const selection = document.select[0];
    const group = selection?.kind === "sub" ? selection.value.query : undefined;
    const key = group?.groupBy?.keys[0];
    const columnRef = key && selectedProperty(key.expression);
    if (!group || !columnRef || columnRef.binding !== group.from.binding || !group.from.source.objectType)
        return unsupported;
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
    if (!decode) return unsupported;

    let response;
    try {
        response = await read(document, settings);
    } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof BackendError) {
            if (
                error.kind === "NotImplemented" ||
                (error.kind === "InvalidRequest" && error.operation === "foundry.aggregateSubset")
            )
                return unsupported;
            if (
                error.kind === "InvalidResponse" &&
                error.issues?.some((issue) => issue.code === inexactAggregateIssue)
            )
                return { status: "unsupported", reason: "inexact" };
        }
        throw error;
    }
    signal?.throwIfAborted();
    const decoded = decode(response);
    if (decoded._tag === "None")
        throw failure("InvalidResponse", "Expected scalar groups for the requested property.");
    const { groups } = decoded.value;
    const values = [...new Set(groups.map((row) => row.value ?? undefined))];
    return {
        status: "exact",
        values: limit === undefined ? values : values.slice(0, limit),
        complete: limit === undefined || groups.length <= limit,
    };
}
