import { BackendError } from "@party-stack/ontology-backend";
import { field, selectField, sub } from "@party-stack/ontology-spec/query/ir";
import { resolveType } from "@party-stack/ontology-spec/utils";
import { inexactAggregateIssue } from "@party-stack/ontology-storage/query";
import { Schema } from "effect";
import type { LiveOntology } from "./live/LiveOntology.js";
import type { Expression, OntologyDefinition } from "@party-stack/ontology-spec";

type Scalar = string | number | boolean;

export interface DistinctValuesOptions {
    readonly objectType: string;
    readonly property: string;
    /** A Query IR predicate over the `object` binding, applied before grouping. */
    readonly where?: Expression;
    readonly direction?: "asc" | "desc";
    readonly nulls?: "first" | "last";
    /** Omit to request every distinct value. A bounded read requests one extra group. */
    readonly limit?: number;
    readonly signal?: AbortSignal;
}

export type DistinctValuesResult<Value extends Scalar = Scalar> =
    | {
          readonly status: "exact";
          readonly values: readonly (Value | undefined)[];
          readonly complete: boolean;
      }
    | { readonly status: "unsupported"; readonly reason: "unsupported" | "inexact" };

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
    new BackendError({ operation: "distinctValues", kind, message, retryable: false });

/** Read ordered distinct scalar keys once, without subscribing to objects. A missing key
 * is `undefined`. Unsupported or inexact groupings have no usable values. Permission,
 * cancellation, availability and malformed response errors propagate to the caller. */
export function distinctValues<
    O extends OntologyDefinition,
    T extends keyof O["objectTypes"] & string,
    P extends keyof O["objectTypes"][T] & string,
>(
    ontology: LiveOntology<O>,
    options: DistinctValuesOptions & { readonly objectType: T; readonly property: P }
): Promise<DistinctValuesResult<O["objectTypes"][T][P] & Scalar>>;
export async function distinctValues(
    ontology: Pick<LiveOntology, "ir" | "query">,
    options: DistinctValuesOptions
): Promise<DistinctValuesResult> {
    const { objectType, property, where, direction = "asc", nulls = "last", limit, signal } = options;
    signal?.throwIfAborted();
    if (
        limit !== undefined &&
        (!Number.isSafeInteger(limit) || limit < 1 || limit === Number.MAX_SAFE_INTEGER)
    )
        throw failure(
            "InvalidRequest",
            "Distinct value limits must be positive integers with room for lookahead."
        );
    const object = ontology.ir.objectTypes.find((type) => type.name === objectType);
    const column = object?.properties.find((item) => item.name === property);
    if (!column) throw failure("InvalidRequest", "Unknown object type or property.");
    let type = resolveType(ontology.ir, column.type);
    while (type.kind === "optional") type = resolveType(ontology.ir, type.value.type);
    const decode =
        type.kind === "string"
            ? strings
            : type.kind === "boolean"
              ? booleans
              : type.kind === "double" || type.kind === "float" || type.kind === "integer"
                ? numbers
                : undefined;
    if (!decode) return unsupported;

    const key = field("group", "value");
    const document = {
        select: [
            sub("groups", {
                from: { source: { objectType }, binding: "object" },
                where,
                groupBy: {
                    binding: "group",
                    keys: [{ name: "value", expression: field("object", property) }],
                },
                accuracy: "exact",
                orderBy: [{ expression: key, direction, nulls }],
                page: limit === undefined ? undefined : { limit: limit + 1 },
                select: [selectField("value", key)],
            }),
        ],
    };
    let response;
    try {
        response = await ontology.query(document, { signal });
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
