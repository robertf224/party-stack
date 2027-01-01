import { compileEffectStruct } from "@party-stack/ontology-spec/effect";
import { planTemporalQuery, validateQueryDocument } from "@party-stack/ontology-spec/query/ir";
import { field, local, selectField, sub, type ObjectSubset } from "@party-stack/ontology-spec/query/ir";
import { fieldValues } from "@party-stack/ontology-storage";
import { Effect, Stream, Schema } from "effect";
import { BackendError } from "./errors.js";
import { intersectReadLimits, type ReadLimits } from "./readLimits.js";
import { objectSubset } from "./subset.js";
import type {
    QueryAdapter,
    QueryReader,
    QuerySupport,
    QueryExecutionOptions,
    MaintainQuery,
} from "./query.js";
import type { OntologyIR, QueryDocument } from "@party-stack/ontology-spec";
import type { Index, Query as StorageQuery } from "@party-stack/ontology-storage";

/** Opt in only for capabilities invariant under replacement of a literal
 * by one of the same primitive type. Never cache translations or results. */
export const structuralQueryKey = (document: QueryDocument) =>
    JSON.stringify(document, (_key, node) =>
        node?.kind === "literal"
            ? { kind: "literal", type: node.value?.value === null ? "null" : typeof node.value?.value }
            : node
    );

/** One named root per object region. Replication retains the union by primary key. */
export const objectDocument = (
    input: ObjectSubset | readonly ObjectSubset[],
    select?: readonly string[]
): QueryDocument => {
    const subsets = "from" in input ? [input] : input;
    return {
        select: subsets.map((subset, i) =>
            sub(subsets.length === 1 ? "rows" : "rows" + i, {
                ...subset,
                select: select
                    ? select.map((name) => selectField(name, field(subset.from.binding, name)))
                    : [selectField("value", local(subset.from.binding))],
            })
        ),
    };
};

/** Physical choices live as long as this bound provider. A fresh reader and
 * execution callback bind each snapshot. Never cache values, transactions,
 * literals, grants or watch registrations. */
export function queryPlanner(
    adapter: Pick<QueryAdapter, "supports" | "capabilityKey" | "indexes" | "estimateRows">
) {
    const { supports, capabilityKey } = adapter;
    const decisions = new Map<string, QuerySupport>();
    const support = (document: QueryDocument) => {
        if (!supports) return undefined;
        const key = capabilityKey?.(document);
        if (key === undefined) return supports(document);
        const hit = decisions.get(key);
        if (hit) return hit;
        const result = supports(document);
        if (decisions.size >= 256) decisions.delete(decisions.keys().next().value!);
        decisions.set(key, result);
        return result;
    };
    const counts = new Map<string, number>();
    return {
        support,
        reader: (reader: QueryReader) => planningReader(reader, adapter, counts),
        fragments: (execute: QueryExecutionOptions["pushdown"]): QueryExecutionOptions["pushdown"] =>
            execute &&
            ((fragment, inputs) =>
                (support(fragment)?.execute ?? "exact") === "exact" ? execute(fragment, inputs) : undefined),
    };
}

export function validateMaintenance(
    ir: OntologyIR,
    maintain: MaintainQuery,
    limits?: ReadLimits
): MaintainQuery {
    return (document, settings) => {
        // Native adapter maintenance operates over deterministic documents.
        // The outer clock planner supplies a bound document with its heads.
        if (planTemporalQuery(document)) return;
        const issues = validateQueryDocument(ir, document);
        if (issues.length)
            return Stream.fail(
                new BackendError({
                    operation: "liveQuery",
                    kind: "InvalidRequest",
                    message: "Invalid query definition.",
                    retryable: false,
                    issues,
                })
            );
        let inputs: Record<string, unknown> | undefined;
        if (document.inputs?.length || settings?.inputs) {
            try {
                inputs = Schema.decodeUnknownSync(
                    Schema.toEncoded(compileEffectStruct(ir, document.inputs ?? []))
                )(settings?.inputs ?? {}) as Record<string, unknown>;
            } catch {
                return Stream.fail(
                    new BackendError({
                        operation: "liveQuery",
                        kind: "InvalidRequest",
                        message: "Query inputs do not match their definition.",
                        retryable: false,
                    })
                );
            }
        }
        return maintain(document, { inputs, readLimits: intersectReadLimits(limits, settings?.readLimits) });
    };
}
function planningReader(
    reader: QueryReader,
    { estimateRows, indexes }: Pick<QueryAdapter, "estimateRows" | "indexes">,
    counts: Map<string, number>
): QueryReader {
    function indexedRows(where: StorageQuery["where"], index: Index): number | undefined {
        if (where?.kind === "and") {
            for (const term of where.value.expressions) {
                const size = indexedRows(term, index);
                if (size !== undefined) return size;
            }
            return;
        }
        return fieldValues(where, index.field.path)?.length;
    }
    const fragment = (type: string, scan: StorageQuery) =>
        objectDocument(objectSubset(type, { where: scan.where }));
    return {
        ...reader,
        estimateRows(type, scan) {
            const document = fragment(type, scan);
            const estimate = estimateRows?.(document);
            if (estimate !== undefined && Number.isFinite(estimate) && estimate >= 0) return estimate;
            for (const index of indexes?.(type) ?? []) {
                if (!index.unique || index.multiEntry || index.size) continue;
                const size = indexedRows(scan.where, index);
                if (size !== undefined) return size;
            }
            return counts.get(structuralQueryKey(document));
        },
        loadSubset(type, scan, columns, requested) {
            const rows = reader.loadSubset(type, scan, columns, requested);
            // Probes request whole rows. Ordinary projections need no key.
            if (columns || !scan?.limit || scan.after || scan.offset) return rows;
            return rows.pipe(
                Effect.tap((result) =>
                    Effect.sync(() => {
                        const key = structuralQueryKey(fragment(type, scan));
                        if (result.length === scan.limit) {
                            if ((counts.get(key) ?? Infinity) < result.length) counts.delete(key);
                            return;
                        }
                        if (counts.size >= 256) counts.delete(counts.keys().next().value!);
                        counts.set(key, result.length);
                    })
                )
            );
        },
    };
}
