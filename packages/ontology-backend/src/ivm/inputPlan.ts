import { prepareQuery } from "@party-stack/ontology-storage/query";
import { Effect } from "effect";
import { BackendError } from "../errors.js";
import { readLimitExceeded, requestedRows, type ReadLimits } from "../readLimits.js";
import type { CompiledSubset } from "../subset.js";
import type { OntologyIR, Query, QueryDocument } from "@party-stack/ontology-spec";

export interface InputSource {
    readonly ir: OntologyIR;
    readonly context?: Record<string, unknown>;
    /** An alias names a reader, even when both sides use the same object and primary key. */
    readonly sources?: Readonly<Record<string, OntologyIR>>;
    readonly sourceLimits?: (name: string) => ReadLimits | undefined;
}
export interface PlanOptions {
    readonly inputs?: Record<string, unknown>;
    readonly readFrom?: "local" | "replica" | "committed";
}

/** Bind inputs once per plan. A dependency on another object during
 * lowering sends the whole document to the general executor. */
export function prepareInputs(source: InputSource, document: QueryDocument, settings: PlanOptions) {
    const reader = (ir: OntologyIR) => ({
        ir,
        loadSubset: () =>
            Effect.fail(
                new BackendError({
                    operation: "query",
                    kind: "NotImplemented",
                    retryable: false,
                    message: "The input depends on another source.",
                })
            ),
    });
    return prepareQuery(document, {
        reader: reader(source.ir),
        sources:
            source.sources &&
            Object.fromEntries(Object.entries(source.sources).map(([name, ir]) => [name, reader(ir)])),
        context: source.context,
        inputs: settings.inputs,
        error: (failure) => new BackendError({ ...failure, operation: "query", retryable: false }),
    });
}
export type InputPlan = Effect.Success<ReturnType<typeof prepareInputs>>;

/** Require an exact physical input. A residual would make demand incomplete. */
export const exactInput = Effect.fnUntraced(function* (
    executor: InputPlan,
    query: Query
): Effect.fn.Return<CompiledSubset | undefined, BackendError> {
    const source = query.from.source;
    if (!source.objectType || query.groupBy || source.related) return;
    const scan = yield* executor
        .lowerScan(query)
        .pipe(
            Effect.catch((error) =>
                error.kind === "NotImplemented" ? Effect.succeed(undefined) : Effect.fail(error)
            )
        );
    if (!scan) return;
    return {
        objectType: source.objectType,
        ...(Object.values(scan).some((v) => v !== undefined) ? { query: scan } : {}),
    };
});

/** Only called after validating the document against these sources. */
export function inputBinding(source: InputSource, ontology?: string, limits?: ReadLimits) {
    return {
        ontology,
        ir: ontology ? source.sources![ontology]! : source.ir,
        limits: ontology ? source.sourceLimits?.(ontology) : limits,
    };
}
export interface BoundedInput {
    readonly ontology?: string;
    readonly scan: CompiledSubset;
    /** Only reduction plans can discard all other columns after filtering.
     * The acquisition request still means whole entities for offline coverage. */
    readonly retain?: readonly string[];
    readonly probe?: number;
    readonly check?: (count: number) => BackendError | undefined;
}
export function boundedInput(
    scan: CompiledSubset,
    pk: string,
    settings: PlanOptions,
    { ontology, limits }: ReturnType<typeof inputBinding>
): BoundedInput {
    const { objectType, query } = scan;
    if (
        settings.readFrom === "local" ||
        !limits ||
        requestedRows(query, pk) !== Infinity ||
        limits.maxUnboundedRows >= Number.MAX_SAFE_INTEGER
    )
        return { scan, ontology };
    const budget = limits.maxUnboundedRows;
    return {
        ontology,
        scan: { objectType, query: { ...query, limit: budget + 1 } },
        probe: budget + 1,
        check: (count: number): BackendError | undefined =>
            count <= budget
                ? undefined
                : readLimitExceeded({
                      operation: "query",
                      subject: "This read of " + objectType,
                      budget,
                      limits,
                      reason: "Narrow the filter or request an explicit window.",
                  }),
    };
}
