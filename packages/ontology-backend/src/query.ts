import { cursorOf, evaluateQuery, rebindFilter } from "@party-stack/ontology-storage";
import { executeQuery as execute, queryExecutor as executor } from "@party-stack/ontology-storage/query";
import { Effect } from "effect";
import { BackendError } from "./errors.js";
import { compileObjectSubset, objectSubset, resolveSubsetSnapshot } from "./subset.js";
import type { BackendSnapshot, OntologyBackendService } from "./index.js";
import type { Expression, OntologyIR } from "@party-stack/ontology-spec";
import type { QueryDocument } from "@party-stack/ontology-spec";
import type { AggregateSubset, ObjectSubset } from "@party-stack/ontology-spec/query/ir";
import type { AggregateQuery } from "@party-stack/ontology-storage";
import type {
    QueryReader as Reader,
    QueryExecutionOptions as ExecutionOptions,
    QueryFailure,
} from "@party-stack/ontology-storage/query";

export type { QueryEntity } from "@party-stack/ontology-storage/query";
export type QueryReader = Reader<BackendError>;
export type QueryExecutionOptions = Omit<ExecutionOptions<BackendError>, "error">;
const error = (failure: QueryFailure) =>
    new BackendError({
        operation: "query",
        ...failure,
        retryable: false,
    });

/** Backend boundary for the shared storage query engine, including authorized readers. */
export function queryExecutor(options: QueryExecutionOptions) {
    return executor({ ...options, error });
}
export const executeQuery = Effect.fn("Backend.query")(function* (
    document: QueryDocument,
    options: QueryExecutionOptions
) {
    return yield* execute(document, { ...options, error });
});

/** A storage aggregate query as a source-bound subset, over the storage row binding. */
export const aggregateSubset = (
    objectType: string,
    query: AggregateQuery,
    binding = "row"
): AggregateSubset => {
    const rebind = (expression: Expression) => rebindFilter(expression, binding);
    return {
        from: { source: { objectType }, binding },
        ...(query.where ? { where: rebind(query.where) } : {}),
        keys: query.keys.map((key) => ({ name: key.name, expression: rebind(key.expression) })),
        measures: query.measures.map((measure) => ({
            name: measure.name,
            expression: rebind(measure.expression),
        })),
        accuracy: query.accuracy,
    };
};
/** Finite query execution cannot interpret an incomplete subset as an absence. */
const subsetReader = (
    ir: OntologyIR,
    backend: Pick<OntologyBackendService, "loadSubset" | "aggregateSubset">
): QueryReader => ({
    ir,
    ...(backend.aggregateSubset && {
        aggregateSubset: (objectType, query) => backend.aggregateSubset!(aggregateSubset(objectType, query)),
    }),
    loadSubset: (objectType, query) =>
        backend.loadSubset(objectSubset(objectType, query)).pipe(
            Effect.flatMap((snapshot) =>
                resolveSubsetSnapshot(ir, objectSubset(objectType, query), snapshot)
            ),
            Effect.map((resolved) => resolved.snapshot),
            Effect.flatMap((snapshot) =>
                snapshot.complete
                    ? Effect.succeed(snapshot.rows)
                    : Effect.fail(
                          new BackendError({
                              operation: "query.read",
                              kind: "InvalidResponse",
                              message: "Query evaluation requires a complete subset snapshot.",
                              retryable: false,
                          })
                      )
            )
        ),
});

/**
 * Fills a window a provider answered from a looser filter (`scannedThrough`): asks again from
 * the last row read, twice as many rows each time, until the request's own filter has matched
 * its whole window or the source has no more rows. The result covers the request exactly.
 */
const fillWindow = (
    ir: OntologyIR,
    context: Record<string, unknown> | undefined,
    loadSubset: OntologyBackendService["loadSubset"]
) =>
    Effect.fnUntraced(function* (request: ObjectSubset, first: BackendSnapshot) {
        const compiled = yield* compileObjectSubset(ir, request, context);
        const query = compiled.query ?? {};
        const wanted = (query.offset ?? 0) + (query.limit ?? Infinity);
        const rows = new Map(first.rows.map((row) => [row.key, row]));
        // A source that cannot apply the request's cursor reads from the start of the order, so
        // rows before the cursor do not count towards its window.
        const matching = () =>
            evaluateQuery([...rows.values()], {
                where: query.where,
                orderBy: query.orderBy,
                after: query.after,
            }).length;
        // A page after `through` no longer carries the request's own cursor. A source that could
        // not apply that one can answer this page exactly, and a full page is then not the last.
        const reached = (page: BackendSnapshot, size: number) => {
            const whole = page.fulfilledSubset && !page.fulfilledSubset.page;
            if (!query.after || whole || page.rows.length < size) return undefined;
            return cursorOf(evaluateQuery(page.rows, { orderBy: query.orderBy }).at(-1)!, query);
        };
        let through = first.scannedThrough;
        let size = Math.max(1, first.rows.length);
        let fetched = first.fetchedRows ?? first.rows.length;
        let pages = 1;
        while (through && matching() < wanted) {
            size *= 2;
            const next = yield* loadSubset({
                ...request,
                page: { limit: size, after: { values: [...through.values], key: through.key } },
            });
            for (const row of next.rows) rows.set(row.key, row);
            fetched += next.fetchedRows ?? next.rows.length;
            through = next.scannedThrough ?? reached(next, size);
            pages++;
        }
        yield* Effect.annotateCurrentSpan({ windowPages: pages, windowFetchedRows: fetched });
        const { scannedThrough: _scanned, ...rest } = first;
        return { ...rest, rows: [...rows.values()], fetchedRows: fetched } satisfies BackendSnapshot;
    });

/** Install shared finite query execution when a provider has no native executor, and fill
 * windows a provider answered from a looser filter. */
export function makeOntologyBackend(
    options: Omit<OntologyBackendService, "query"> & {
        readonly ir: OntologyIR;
        readonly context?: Record<string, unknown>;
        readonly query?: OntologyBackendService["query"];
    }
): OntologyBackendService {
    const { ir, context, query, ...provider } = options;
    const fill = fillWindow(ir, context, provider.loadSubset);
    const backend: Omit<OntologyBackendService, "query"> = {
        ...provider,
        loadSubset: (request) =>
            provider
                .loadSubset(request)
                .pipe(
                    Effect.flatMap((snapshot) =>
                        snapshot.scannedThrough ? fill(request, snapshot) : Effect.succeed(snapshot)
                    )
                ),
    };
    const reader = subsetReader(ir, backend);
    return {
        ...backend,
        query:
            query ??
            ((document, options) =>
                executeQuery(document, {
                    reader,
                    context,
                    inputs: options?.inputs,
                    // Provider rows are remote: a grouped query the provider cannot aggregate
                    // natively fails rather than reading every row to group in memory.
                    aggregation: "pushdown",
                }).pipe(Effect.map((result) => result.value))),
    };
}
