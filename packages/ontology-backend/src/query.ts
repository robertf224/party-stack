import { evaluateQuery, rebindFilter } from "@party-stack/ontology-storage";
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
    backend: Pick<OntologyBackendService, "loadSubset" | "aggregateSubset">,
    read: (subset: ObjectSubset, select?: readonly string[]) => Effect.Effect<BackendSnapshot, BackendError>
): QueryReader => ({
    ir,
    ...(backend.aggregateSubset && {
        aggregateSubset: (objectType, query) => backend.aggregateSubset!(aggregateSubset(objectType, query)),
    }),
    loadSubset: (objectType, query, select) =>
        read(objectSubset(objectType, query), select).pipe(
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
        const matching = () =>
            evaluateQuery([...rows.values()], { where: query.where, orderBy: query.orderBy }).length;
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
            through = next.scannedThrough;
            pages++;
        }
        yield* Effect.annotateCurrentSpan({ windowPages: pages, windowFetchedRows: fetched });
        const { scannedThrough: _scanned, ...rest } = first;
        return { ...rest, rows: [...rows.values()], fetchedRows: fetched } satisfies BackendSnapshot;
    });

/** A physical object read. An omitted selection requests whole objects. Selected
 * rows are transient inputs to finite execution and never populate replica coverage. */
export interface ObjectRead {
    readonly subset: ObjectSubset;
    readonly select?: readonly string[];
}
/** Value-independent scan capabilities. Native translations that depend on
 * particular literals stay inside the adapter. The planner owns residual work. */
export interface ReadShape {
    readonly objectType: string;
    readonly filter?: Expression["kind"];
    readonly ordered: boolean;
    readonly windowed: boolean;
    readonly select?: readonly string[];
}
export type ReadSupport =
    | { readonly kind: "exact" }
    | { readonly kind: "broader"; readonly omit: "window" | "filter" }
    | { readonly kind: "unsupported" };
export interface QuerySupport {
    readonly execute: ReadSupport;
    readonly watch: ReadSupport;
}
const shapeOf = (subset: ObjectSubset, select?: readonly string[]): ReadShape => ({
    objectType: subset.from.source.objectType,
    filter: subset.where?.kind,
    ordered: !!subset.orderBy?.length,
    windowed: !!subset.page,
    select,
});
// Dropping a predicate must also drop the window: the first ten candidates
// may contain none of the first ten matches. Never widen the object type.
const widen = (subset: ObjectSubset, plan: ReadSupport | undefined): ObjectSubset =>
    plan?.kind !== "broader"
        ? subset
        : { from: subset.from, ...(plan.omit === "window" && subset.where ? { where: subset.where } : {}) };

type ReadAdapter =
    | {
          readonly execute: (read: ObjectRead) => Effect.Effect<BackendSnapshot, BackendError>;
          readonly loadSubset?: never;
      }
    | { readonly loadSubset: OntologyBackendService["loadSubset"]; readonly execute?: never };

type ActionMethods = Pick<
    OntologyBackendService,
    | "supportsIdempotency"
    | "applyAction"
    | "validateAction"
    | "resolveActionParameters"
    | "actionCapabilities"
>;
type ActionAdapter =
    | (ActionMethods & { readonly action?: never })
    | { readonly action: (name: string) => import("./index.js").ActionBinding | undefined };

function bindActions(ir: OntologyIR, action: NonNullable<ActionAdapter["action"]>): ActionMethods {
    const bindings = new Map<string, import("./index.js").ActionBinding>();
    for (const type of ir.actionTypes) {
        const binding = action(type.name);
        if (binding) bindings.set(type.name, binding);
    }
    const actionCapabilities = Array.from(bindings, ([name, binding]) => ({
        name,
        supportsIdempotency: binding.supportsIdempotency,
        validate: !!binding.validate,
        resolveParameters: !!binding.resolveParameters,
    }));
    const unavailable = (operation: string, name: string) =>
        Effect.fail(
            new BackendError({
                operation,
                kind: ir.actionTypes.some((a) => a.name === name) ? "NotImplemented" : "InvalidRequest",
                message: "This action operation is unavailable.",
                retryable: false,
                actionOutcome: "not-committed",
            })
        );
    return {
        actionCapabilities,
        supportsIdempotency:
            actionCapabilities.length > 0 && actionCapabilities.every((a) => a.supportsIdempotency),
        applyAction: ({ name, ...request }) =>
            bindings.get(name)?.apply(request) ?? unavailable("applyAction", name),
        validateAction: actionCapabilities.some((a) => a.validate)
            ? (name, params, settings) =>
                  bindings.get(name)?.validate?.(params, settings) ?? unavailable("validateAction", name)
            : undefined,
        resolveActionParameters: actionCapabilities.some((a) => a.resolveParameters)
            ? (name, params) =>
                  bindings.get(name)?.resolveParameters?.(params) ??
                  unavailable("resolveActionParameters", name)
            : undefined,
    };
}

/** Install shared finite query execution when a provider has no native executor, and fill
 * windows a provider answered from a looser filter. */
export function makeOntologyBackend(
    options: Omit<OntologyBackendService, "query" | "loadSubset" | keyof ActionMethods> &
        ActionAdapter &
        ReadAdapter & {
            readonly ir: OntologyIR;
            readonly context?: Record<string, unknown>;
            readonly query?: OntologyBackendService["query"];
            readonly supports?: (shape: ReadShape) => QuerySupport;
            readonly watch?: OntologyBackendService["watchSubset"];
        }
): OntologyBackendService {
    const {
        ir,
        context,
        query,
        execute,
        loadSubset,
        action: _lookup,
        supports,
        watch,
        ...provider
    } = options.action ? { ...options, ...bindActions(options.ir, options.action) } : options;
    const read = (subset: ObjectSubset, select?: readonly string[]) => {
        let plan = supports?.(shapeOf(subset, select)).execute;
        if (plan?.kind === "unsupported" && select) {
            select = undefined;
            plan = supports?.(shapeOf(subset)).execute;
        }
        if (plan?.kind === "unsupported")
            return Effect.fail(
                new BackendError({
                    kind: "NotImplemented",
                    operation: "loadSubset",
                    retryable: false,
                    message: "Unsupported object read.",
                })
            );
        const requested = widen(subset, plan);
        const load = (part: ObjectSubset) => (execute ? execute({ subset: part, select }) : loadSubset(part));
        if (requested !== subset)
            return compileObjectSubset(ir, subset, context).pipe(
                Effect.andThen(() => load(requested)),
                Effect.map((snapshot) => ({
                    ...snapshot,
                    fulfilledSubset: snapshot.fulfilledSubset ?? requested,
                }))
            );
        return load(subset).pipe(
            Effect.flatMap((snapshot) =>
                snapshot.scannedThrough
                    ? fillWindow(ir, context, load)(subset, snapshot)
                    : Effect.succeed(snapshot)
            )
        );
    };
    const subscribe = watch ?? provider.watchSubset;
    const backend = {
        ...provider,
        watchSubset:
            subscribe &&
            ((subset: ObjectSubset) => {
                const plan = supports?.(shapeOf(subset)).watch;
                return plan?.kind === "unsupported" ? undefined : subscribe(widen(subset, plan));
            }),
        loadSubset: (subset: ObjectSubset) => read(subset),
    };
    const reader = subsetReader(ir, backend, read);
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
