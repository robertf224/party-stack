import {
    sub,
    resolveQuerySources,
    validateQueryDocument,
    field,
    local,
    selectField,
    type AggregateSnapshot,
    type AggregateSubset,
    type ObjectSubset,
} from "@party-stack/ontology-spec/query/ir";
import { evaluateQuery, rebindFilter } from "@party-stack/ontology-storage";
import { executeQuery as execute, queryExecutor as executor } from "@party-stack/ontology-storage/query";
import { Effect, Stream, Predicate } from "effect";
import { BackendError } from "./errors.js";
import { compileObjectSubset, objectSubset, resolveSubsetSnapshot } from "./subset.js";
import type { BackendSnapshot, OntologyBackendService } from "./index.js";
import type { Expression, OntologyIR } from "@party-stack/ontology-spec";
import type { QueryDocument } from "@party-stack/ontology-spec";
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
    group: QueryAdapter["group"],
    read: (subset: ObjectSubset, select?: readonly string[]) => Effect.Effect<BackendSnapshot, BackendError>
): QueryReader => ({
    ir,
    ...(group && {
        aggregateSubset: (objectType, query) => group(aggregateSubset(objectType, query)),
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
const fillWindow = (ir: OntologyIR, context: Record<string, unknown> | undefined, loadSubset: Scan) =>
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
type Settings = { readonly inputs?: Record<string, unknown> };
export type DocumentQuery = (
    document: QueryDocument,
    options?: Settings
) => Effect.Effect<Record<string, unknown>, BackendError>;
export type Scan = (
    selection: ObjectSubset,
    select?: readonly string[]
) => Effect.Effect<BackendSnapshot, BackendError>;
export interface BackendQuery {
    (document: QueryDocument, options?: Settings): Effect.Effect<Record<string, unknown>, BackendError>;
    (selection: ObjectSubset): Effect.Effect<BackendSnapshot, BackendError>;
}

/** Keep coverage metadata out of projected results, even for an identity projection. */
export function queryHandler(execute: DocumentQuery, scan: Scan): BackendQuery {
    function query(document: QueryDocument, options?: Settings): ReturnType<DocumentQuery>;
    function query(selection: ObjectSubset): ReturnType<Scan>;
    function query(request: QueryDocument | ObjectSubset, options?: Settings) {
        return "from" in request ? scan(request) : execute(request, options);
    }
    return query;
}

export type QuerySupport = {
    readonly execute: "exact" | "unsupported";
    readonly watch: "exact" | "unsupported";
};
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

/** Recognize one independent, source-bound identity or column projection. */
export function objectRead(document: QueryDocument): ObjectRead | undefined {
    const item = document.select[0];
    if (document.select.length !== 1 || item?.kind !== "sub" || item.value.cardinality !== "many") return;
    const { from, select, groupBy, ...rest } = item.value.query;
    if (groupBy || !from.source.objectType || from.source.related || from.source.ontology) return;
    const subset = {
        ...rest,
        from: { binding: from.binding, source: { objectType: from.source.objectType } },
    };
    const columns: string[] = [];
    for (const col of select) {
        if (col.kind !== "field") return;
        const e = col.value.expression;
        if (select.length === 1 && e.kind === "localReference" && e.value.name === from.binding)
            return { subset };
        if (
            e.kind !== "getAt" ||
            e.value.source.kind !== "localReference" ||
            e.value.source.value.name !== from.binding ||
            e.value.path.length !== 1
        )
            return;
        columns.push(e.value.path[0]!);
    }
    return { subset, select: columns };
}

export interface QueryAdapter {
    readonly supports?: (query: QueryDocument) => QuerySupport;
    readonly capabilityKey?: (query: QueryDocument) => string;
    readonly execute?: DocumentQuery;
    /** Leaf access for adapters that cannot return general projections. */
    readonly scan?: Scan;
    readonly group?: (query: AggregateSubset) => Effect.Effect<AggregateSnapshot, BackendError>;
}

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

type Watch = NonNullable<OntologyBackendService["watch"]>;
/** Translate a physical row watcher into a document watcher. A projection
 * can be invalidated by a change to any of the watched objects. */
export const watchObjects =
    (observe: (subset: ObjectSubset) => ReturnType<Watch>): Watch =>
    (document) => {
        const read = objectRead(document);
        return read && observe(read.subset);
    };

/** A fallback for a grouped or correlated projection. Watch each distinct
 * local source, including relations and EXISTS. A dynamic lookup or another
 * binding needs its own plan. A partial set must never establish freshness. */
function dependencies(ir: OntologyIR, document: QueryDocument): string[] | undefined {
    const types = new Set<string>();
    const visit = (node: unknown): boolean => {
        if (Array.isArray(node)) return node.every(visit);
        if (!Predicate.isObject(node)) return true;
        if (Predicate.hasProperty(node, "kind")) {
            if (node.kind === "literal") return true;
            if (node.kind === "lookup" || node.kind === "related") return false;
        }
        if (Predicate.hasProperty(node, "from") && Predicate.hasProperty(node.from, "source")) {
            const source = node.from.source;
            if (
                !Predicate.hasProperty(source, "objectType") ||
                typeof source.objectType !== "string" ||
                (Predicate.hasProperty(source, "ontology") && source.ontology !== undefined)
            )
                return false;
            types.add(source.objectType);
        }
        return Object.values(node).every(visit);
    };
    if (validateQueryDocument(ir, document).length) return;
    if (visit(resolveQuerySources(ir, document).select) && types.size) return [...types];
}

// A hint from any dependency wakes the entire document. Losing even one
// subscription invalidates the combined watch.
function together(parts: ReturnType<Watch>[]): ReturnType<Watch> {
    if (!parts.length || !parts.every((part) => part !== undefined)) return;
    return Effect.all(parts).pipe(
        Effect.map((streams) =>
            streams
                .map((stream) => stream.pipe(Stream.map((event) => (event === "reset" ? event : undefined))))
                .reduce((left, right) => Stream.merge(left, right, { haltStrategy: "either" }))
        )
    );
}

function* candidates(subset: ObjectSubset) {
    yield subset;
    if (subset.page || subset.orderBy?.length) yield { from: subset.from, where: subset.where };
    if (subset.where) yield { from: subset.from };
}

const unsupported = (message: string) =>
    new BackendError({
        kind: "NotImplemented",
        operation: "query",
        retryable: false,
        message,
    });

/** Native fragments are attempted before the common evaluator lowers a
 * selection into independent roots, correlated reads and residual work. */
export function makeOntologyBackend(
    options: Omit<OntologyBackendService, "query" | "watch" | keyof ActionMethods> &
        ActionAdapter &
        QueryAdapter & {
            readonly ir: OntologyIR;
            readonly context?: Record<string, unknown>;
            readonly watch?: Watch;
        }
): OntologyBackendService {
    const {
        ir,
        context,
        execute,
        scan,
        group,
        action: _lookup,
        supports,
        capabilityKey,
        watch,
        ...provider
    } = options.action ? { ...options, ...bindActions(options.ir, options.action) } : options;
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
    const read: Scan = (subset, select) => {
        for (const requested of candidates(subset)) {
            for (const columns of select ? [select, undefined] : [undefined]) {
                const fragment = objectDocument(requested, columns);
                if (support(fragment)?.execute === "unsupported") continue;
                const load: Scan =
                    scan ??
                    ((part) => {
                        if (!execute) return Effect.fail(unsupported("No object reader."));
                        const pk = ir.objectTypes.find(
                            (o) => o.name === part.from.source.objectType
                        )?.primaryKey;
                        return execute(objectDocument(part, columns)).pipe(
                            Effect.flatMap(({ rows }): ReturnType<Scan> => {
                                if (!pk || !Array.isArray(rows))
                                    return Effect.fail(unsupported("Missing query identity."));
                                const values = rows.map((row) => (columns ? row : row.value));
                                if (
                                    values.some(
                                        (v) => !v || (typeof v[pk] !== "string" && typeof v[pk] !== "number")
                                    )
                                )
                                    return Effect.fail(
                                        new BackendError({
                                            operation: "query",
                                            kind: "InvalidResponse",
                                            message: "Missing object key.",
                                            retryable: false,
                                        })
                                    );
                                return Effect.succeed({
                                    complete: true,
                                    rows: values.map((value) => ({ key: value[pk], value })),
                                });
                            })
                        );
                    });
                const fetch = (part: ObjectSubset) => load(part, columns);
                if (requested !== subset)
                    return compileObjectSubset(ir, subset, context).pipe(
                        Effect.andThen(() => fetch(requested)),
                        Effect.map((snapshot) => ({
                            ...snapshot,
                            fulfilledSubset: snapshot.fulfilledSubset ?? requested,
                        }))
                    );
                return fetch(subset).pipe(
                    Effect.flatMap((snapshot) =>
                        snapshot.scannedThrough
                            ? fillWindow(ir, context, fetch)(subset, snapshot)
                            : Effect.succeed(snapshot)
                    )
                );
            }
        }
        return Effect.fail(unsupported("No supported object query."));
    };
    const reader = subsetReader(ir, group, read);
    const planWatch: Watch = (document) => {
        if (!watch) return;
        if (support(document)?.watch !== "unsupported") return watch(document);
        if (document.select.length > 1)
            return together(document.select.map((item) => planWatch({ ...document, select: [item] })));
        const leaf = objectRead(document);
        if (!leaf) {
            const types = dependencies(ir, document);
            return types && together(types.map((type) => planWatch(objectDocument(objectSubset(type)))));
        }
        for (const part of candidates(leaf.subset)) {
            const candidate = objectDocument(part);
            if (support(candidate)?.watch === "exact") return watch(candidate);
        }
        return;
    };
    return {
        ...provider,
        watch: watch && planWatch,
        query: queryHandler(
            (document, settings) =>
                executeQuery(document, {
                    reader,
                    context,
                    inputs: settings?.inputs,
                    aggregation: "pushdown",
                    pushdown:
                        execute &&
                        ((fragment, inputs) =>
                            support(fragment)?.execute === "unsupported"
                                ? undefined
                                : execute(fragment, { inputs })),
                }).pipe(Effect.map((result) => result.value)),
            read
        ),
    };
}
