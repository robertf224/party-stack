import {
    queryData,
    aggregateDocument,
    aggregateSnapshot,
    objectResult,
    objectSnapshot,
} from "./execution.js";
import type { QuerySettings, QueryResult } from "./execution.js";
export {
    queryData,
    readObjects,
    objectResult,
    objectSnapshot,
    aggregateRead,
    aggregateResult,
    type QuerySettings,
    type QueryResult,
    type BackendQuery,
} from "./execution.js";
import {
    equalValues,
    planTemporalQuery,
    resolveQuerySources,
    validateQueryDocument,
    type ObjectSubset,
} from "@party-stack/ontology-spec/query/ir";
import { cursorOf, evaluateQuery } from "@party-stack/ontology-storage";
import {
    afterCursor,
    compareCursors,
    compileFilter,
    executeQuery as execute,
    prepareQuery,
    queryExecutor as executor,
} from "@party-stack/ontology-storage/query";
import { RuntimeError } from "@party-stack/runtime";
import { Clock, Context, Effect, Exit, Scope, Stream, Predicate } from "effect";
import { BackendError } from "./errors.js";
import { acquirePoll } from "./poll.js";
import { checkedResults, waitForProgress, resultChanges, type LiveQueryBatch } from "./queryChanges.js";
import { observeClock } from "./queryClock.js";
import { objectDocument, queryPlanner, validateMaintenance } from "./queryPlanner.js";
import {
    intersectReadLimits,
    requestedRows,
    readBudget,
    readLimitExceeded,
    resolveReadLimits,
    type ReadLimits,
} from "./readLimits.js";
import { referenceKeyHints, aggregateKeyHints } from "./referenceKeys.js";
import { requestBudget } from "./requestBudget.js";
import { compileObjectSubset, objectSubset, resolveSubsetSnapshot } from "./subset.js";
import type { BackendSnapshot, OntologyBackendService } from "./index.js";
import type { OntologyIR } from "@party-stack/ontology-spec";
import type { QueryDocument } from "@party-stack/ontology-spec";
import type { Index, Key } from "@party-stack/ontology-storage";
import type {
    QueryReader as Reader,
    QueryExecutionOptions as ExecutionOptions,
    QueryFailure,
} from "@party-stack/ontology-storage/query";

export { referenceKeyHints };
export { interestKey, queryInterests } from "./ivm/interests.js";
export { durableView } from "./ivm/durableView.js";
export { durableSelection, type DurableResult } from "./ivm/durable.js";
export { forgetQueryState, type StateBinding } from "./ivm/state.js";
export { committedQuery, maintainedResults, mergeWrites, type QueryWrites } from "./ivm/committed.js";
export { planIncremental } from "./ivm/plan.js";
export { QueryInput } from "./ivm/queryInput.js";
export type { BoundedInput } from "./ivm/inputPlan.js";
export { waitForQueryBoundary } from "./queryClock.js";
export { acquireWatch } from "./watch.js";
export {
    type QueryProgress,
    complete as completeProgress,
    local as localProgress,
    sameProgress,
    satisfies as satisfiesQuery,
} from "./queryProgress.js";
export {
    type LiveQueryBatch,
    type LiveQueryChange,
    materializeQuery,
    queryMaterializer,
    waitForProgress,
    querySnapshots,
    resultChanges,
} from "./queryChanges.js";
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

/** Validate and choose projections without executing any provider read. */
export const planQuery = Effect.fnUntraced(function* (
    document: QueryDocument,
    options: QueryExecutionOptions
) {
    const executor = yield* prepareQuery(document, { ...options, error });
    return yield* executor.plan(document);
});

/** Hold a reader of exact rows to a budget. For a window the planner must
 * evaluate locally, ask for one sentinel after the last affordable candidate.
 * This never marks a shortened prefix as exhaustive. A fully pushed window
 * or a named set of keys already has its own proof. */
export function boundedReader(reader: QueryReader, limits?: ReadLimits): QueryReader {
    if (!limits || (limits.maxUnboundedRows === Infinity && limits.maxOverfetchFactor === Infinity))
        return reader;
    const byType = new Map(reader.ir.objectTypes.map((type) => [type.name, type.primaryKey]));
    return {
        ...reader,
        // Keep the ordinary bounded scan for unbounded projections. Its one
        // extra row is only a sentinel and must not run conversion expressions.
        ...(reader.projectRows && {
            projectRows: (type, query, fields) =>
                query.limit === undefined
                    ? Effect.succeed(undefined)
                    : reader.projectRows!(type, query, fields),
        }),
        ...(reader.semijoin && {
            semijoin: (type, query, targets) => {
                const pk = byType.get(type);
                if (!pk || query.limit !== undefined) return reader.semijoin!(type, query, targets);
                const named = requestedRows(query, pk);
                const budget = readBudget(limits, named);
                if (named <= budget || budget >= Number.MAX_SAFE_INTEGER)
                    return reader.semijoin!(type, query, targets);
                return reader.semijoin!(type, { ...query, limit: budget + 1 }, targets).pipe(
                    Effect.flatMap((rows) =>
                        !rows || rows.length <= budget
                            ? Effect.succeed(rows)
                            : Effect.fail(
                                  readLimitExceeded({
                                      operation: "query",
                                      subject: "This read of " + type,
                                      budget,
                                      limits,
                                      reason: "Narrow the filter or request an explicit window.",
                                  })
                              )
                    )
                );
            },
        }),
        loadSubset(type, query, select, residualRows) {
            const pk = byType.get(type);
            if (!pk || query?.limit !== undefined)
                return reader.loadSubset(type, query, select, residualRows);
            const named = requestedRows(query, pk);
            const budget = readBudget(limits, residualRows ?? named);
            if (named <= budget || budget >= Number.MAX_SAFE_INTEGER)
                return reader.loadSubset(type, query, select, residualRows);
            // Propagate the exact probe size to demand acquisition. Neither
            // speculative spare rows nor a second application of the factor fits.
            return reader.loadSubset(type, { ...query, limit: budget + 1 }, select, budget + 1).pipe(
                Effect.flatMap((rows) =>
                    rows.length <= budget
                        ? Effect.succeed(rows)
                        : Effect.fail(
                              readLimitExceeded({
                                  operation: "query",
                                  subject: "This read of " + type,
                                  budget,
                                  limits,
                                  reason:
                                      residualRows === undefined
                                          ? "Narrow the filter or request an explicit window."
                                          : "The filter or order must be evaluated locally.",
                              })
                          )
                )
            );
        },
    };
}

/** Finite query execution cannot interpret an incomplete subset as an absence. */
const subsetReader = (
    ir: OntologyIR,
    aggregate: QueryReader["aggregate"],
    read: (
        subset: ObjectSubset,
        select?: readonly string[],
        requested?: number
    ) => Effect.Effect<BackendSnapshot, BackendError>
): QueryReader => ({
    ir,
    aggregate,
    loadSubset: (objectType, query, select, requested) =>
        read(objectSubset(objectType, query), select, requested).pipe(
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

// Underreported counts must never grant more room than the rows we saw.
const fetchedCount = (page: BackendSnapshot) => Math.max(page.rows.length, page.fetchedRows ?? 0);

/**
 * Fills a window a provider answered from a looser filter (`scannedThrough`): asks again from
 * the last row read, doubling up to 4096 candidates at a time, until the request's own filter has matched
 * its whole window or the source has no more rows. The result covers the request exactly.
 */
const fillWindow = (
    ir: OntologyIR,
    context: Record<string, unknown> | undefined,
    fetch: (request: ObjectSubset, spent: number) => ReturnType<ObjectReader>,
    budget: number,
    overLimit: () => BackendError
) =>
    Effect.fnUntraced(function* (request: ObjectSubset, first: BackendSnapshot) {
        const compiled = yield* compileObjectSubset(ir, request, context);
        const query = compiled.query ?? {};
        const wanted = (query.offset ?? 0) + (query.limit ?? Infinity);
        const rows = new Map<Key, BackendSnapshot["rows"][number]>();
        // Compile the residual once per read. Examine each new candidate once, even
        // when filling a sparse window takes hundreds of pages. A duplicate may
        // replace a matching row with a nonmatch and must still spend its allowance.
        const test = compileFilter(query.where);
        const matched = new Set<Key>();
        const accept = (page: BackendSnapshot) => {
            for (const row of page.rows) {
                rows.set(row.key, row);
                if (test(row.value) && afterCursor(row, query)) matched.add(row.key);
                else matched.delete(row.key);
            }
        };
        accept(first);
        // A page after `through` no longer carries the request's own cursor. A source that could
        // not apply that one can answer this page exactly, and a full page is then not the last.
        const reached = (page: BackendSnapshot, size: number) => {
            const whole = page.fulfilledSubset && !page.fulfilledSubset.page;
            if (!query.after || whole || page.rows.length < size) return undefined;
            return cursorOf(evaluateQuery(page.rows, { orderBy: query.orderBy }).at(-1)!, query);
        };
        let through = first.scannedThrough;
        let size = Math.max(1, first.rows.length);
        let fetched = fetchedCount(first);
        let pages = 1;
        // The first page may have a broader seek than the logical request.
        // Subsequent pages must always advance from the physical cursor.
        let previous: typeof query.after;
        while (through && matched.size < wanted) {
            if (
                through.values.length !== (query.orderBy?.length ?? 0) ||
                (previous && compareCursors(through, previous, query) <= 0)
            )
                return yield* Effect.fail(
                    new BackendError({
                        operation: "query",
                        kind: "InvalidResponse",
                        retryable: false,
                        message: "The candidate cursor did not advance in query order.",
                    })
                );
            previous = through;
            if (fetched >= budget) return yield* Effect.fail(overLimit());
            size = Math.min(size * 2, 4096, budget - fetched);
            const next = yield* fetch(
                {
                    ...request,
                    page: { limit: size, after: { values: [...through.values], key: through.key } },
                },
                fetched
            );
            if (!next.complete)
                return yield* Effect.fail(
                    new BackendError({
                        operation: "query",
                        kind: "InvalidResponse",
                        retryable: false,
                        message: "Incomplete candidate page.",
                    })
                );
            accept(next);
            fetched += fetchedCount(next);
            through = next.scannedThrough ?? reached(next, size);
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
type ReadSettings = { readonly readLimits?: ReadLimits };
type Settings = ReadSettings & { readonly inputs?: Record<string, unknown> };
export type DocumentQuery = (
    document: QueryDocument,
    options?: Settings
) => Effect.Effect<Record<string, unknown>, BackendError>;
/** A provider may directly maintain the whole, committed answer, independently
 * of finite pushdown, watches or replication. Decline before acquiring demand.
 * Each reader starts with a reset. No batch grants offline entity coverage. */
export type MaintainQuery = (
    document: QueryDocument,
    options?: Settings
) => Stream.Stream<LiveQueryBatch, BackendError> | undefined;

/** Retained views have a scoped cursor and whole-object coverage. Supply
 * a client lease only to include that client's speculative system state. */
export interface RetainQuery {
    readonly delivery: {
        readonly resume?: import("./delivery.js").DeliveryResume;
        readonly policy?: import("./delivery.js").DeliveryPolicy;
        readonly client?: {
            readonly session: import("./clients.js").ClientSession;
            readonly generation: number;
        };
    };
}
export type OpenDelivery = (
    document: QueryDocument,
    options: RetainQuery
) => Effect.Effect<import("./delivery.js").DeliverySubscription, BackendError, import("effect").Scope.Scope>;

type Acknowledge = import("./delivery.js").DeliverySubscription["acknowledge"];
export interface RetainedDelivery {
    readonly open: OpenDelivery;
    /** An ACK can arrive on a different transport after the stream ends.
     * Keep the mode bound to the same authorization scope as the opener. */
    readonly acknowledge: {
        readonly committed?: Acknowledge;
        readonly speculative?: Acknowledge;
    };
}

export interface BackendLiveQuery {
    readonly acknowledge?: RetainedDelivery["acknowledge"];
    (document: QueryDocument, settings?: Settings): ReturnType<MaintainQuery>;
    (document: QueryDocument, settings: RetainQuery): ReturnType<OpenDelivery>;
}

/** Keep the return type honest. Rendering a query result must never produce
 * evidence of a retained set, even if the result happens to contain entities. */
export function liveQueryHandler(maintain?: MaintainQuery, retained?: RetainedDelivery): BackendLiveQuery {
    function run(document: QueryDocument, settings?: Settings): ReturnType<MaintainQuery>;
    function run(document: QueryDocument, settings: RetainQuery): ReturnType<OpenDelivery>;
    function run(document: QueryDocument, settings?: Settings | RetainQuery) {
        if (settings && "delivery" in settings) {
            const mode = settings.delivery.client ? "speculative" : "committed";
            return retained?.acknowledge[mode]
                ? retained.open(document, settings)
                : Effect.fail(unsupported("This query cannot be retained."));
        }
        return maintain?.(document, settings);
    }
    return Object.assign(run, { acknowledge: retained?.acknowledge });
}

type ObjectReader = (
    selection: ObjectSubset,
    select?: readonly string[],
    /** Remaining allowance for this physical read. The reader can fetch one
     * extra row to detect overflow but must never publish a truncated result. */
    allowance?: { readonly maxRows: number; readonly limits: ReadLimits }
) => Effect.Effect<BackendSnapshot, BackendError>;
/** Entity evidence only applies to one canonical, whole-object root. Never
 * turn a projection, grouping or joined view into coverage. */
export function coverageSelection(
    document: QueryDocument,
    settings?: QuerySettings
): Effect.Effect<ObjectSubset, BackendError> {
    const read = objectRead(document);
    if (
        !read ||
        read.select ||
        (settings?.inputs && Object.keys(settings.inputs).length) ||
        !equalValues(document, objectDocument(read.subset))
    )
        return Effect.fail(
            new BackendError({
                operation: "query",
                kind: "InvalidRequest",
                retryable: false,
                message: "Coverage requires one independent whole-object root.",
            })
        );
    return Effect.succeed(read.subset);
}

/** Implement document execution for a provider which only reads object
 * leaves. Projections are evaluated by the ordinary planner. */
export function objectExecutor(read: ObjectReader): QueryAdapter["execute"] {
    return (document, settings) => {
        if (!settings.coverage) return;
        const leaf = objectRead(document);
        if (!leaf || !equalValues(document, objectDocument(leaf.subset, leaf.select))) return;
        const allowance =
            settings.maxRows !== undefined && settings.readLimits
                ? { maxRows: settings.maxRows, limits: settings.readLimits }
                : undefined;
        return read(leaf.subset, leaf.select, allowance).pipe(
            Effect.map((snapshot) => objectResult(snapshot, leaf.select))
        );
    };
}

export type QuerySupport = {
    /** Exact projections may run natively. Inexact scans must return a
     * superset. The engine retains the predicate and applies it before paging. */
    readonly execute: "exact" | "inexact" | "unsupported";
    /** A cursor-capable scan can page candidates in the requested order.
     * It must report scannedThrough until the candidate set is exhausted. */
    readonly candidatePaging?: "cursor";
    readonly watch: "exact" | "unsupported";
};
export { objectDocument, structuralQueryKey } from "./queryPlanner.js";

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
    readonly capabilityKey?: (query: QueryDocument) => string | undefined;
    /** Cheap local cardinality hint for one filtered scan. Never cached as
     * capability support and never used to prove that a result is empty. */
    readonly estimateRows?: (fragment: QueryDocument) => number | undefined;
    /** Already known indexes. A unique equality or membership lookup gives
     * the planner a small cardinality estimate without querying statistics. */
    readonly indexes?: (objectType: string) => readonly Index[];
    /** Decline before I/O to let the planner lower the fragment. Failed
     * operations are never retried as a different physical plan. */
    readonly execute: (
        document: QueryDocument,
        settings: QuerySettings
    ) => Effect.Effect<QueryResult, BackendError> | undefined;
    readonly liveQuery?: MaintainQuery | BackendLiveQuery;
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
        ...(binding.access && { access: binding.access }),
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

/** Dependencies of a grouped or correlated projection. Watch each distinct
 * local source, including relations and EXISTS. A dynamic lookup or another
 * binding needs its own plan. A partial set must never establish freshness. */
export function queryObjectTypes(ir: OntologyIR, document: QueryDocument): string[] | undefined {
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

type Maintenance = Pick<OntologyBackendService, "watch" | "changes" | "check" | "refresh">;

/** A poll is always a hint. It keeps an age bound and cannot stand in for a
 * maintained watch or journal when deciding whether to reuse cached objects. */
export function planQueryPoll(
    backend: Pick<Maintenance, "check" | "refresh">,
    document: QueryDocument,
    settings?: { readonly pollIntervalMs?: number | false; readonly maxCoverageAgeMs?: number }
) {
    const subset = objectRead(document)?.subset;
    const refresh = subset && backend.refresh?.(subset);
    const override = settings?.pollIntervalMs;
    const check = override === undefined && !document.inputs?.length ? backend.check?.(document) : undefined;
    const intervalMs = override ?? check?.intervalMs ?? refresh?.pollIntervalMs;
    if (intervalMs === undefined || intervalMs === false) return;
    const age = settings?.maxCoverageAgeMs ?? refresh?.maxCoverageAgeMs ?? 60_000;
    return { intervalMs, checked: !!check, acquire: acquirePoll(intervalMs, age, check) };
}

/** Acquire before the first read. Use native registration where available,
 * then derive invalidations from the journal, version checks or timed reads.
 * A partial watch cannot establish freshness for the whole query. */
export function planQueryWatch(
    ir: OntologyIR | undefined,
    document: QueryDocument,
    backend: Maintenance
): ReturnType<Watch> {
    // A direct watch cannot inspect unbound inputs. The dependency plan below
    // instead watches all rows of each underlying type.
    const bound = !document.inputs?.length;
    if (bound) {
        const direct = backend.watch?.(document);
        if (direct) return direct;
    }
    const journal = backend.changes;
    const covered = (type: string) =>
        journal?.watch && (!journal.objectTypes || journal.objectTypes.includes(type));
    const types = ir && queryObjectTypes(ir, document);
    if (types?.every(covered)) return journal?.watch;
    if (bound) {
        const poll = planQueryPoll(backend, document);
        if (poll) return poll.acquire;
    }
    if (!types) return;
    const parts = types
        .filter((type) => !covered(type))
        .map((type) => {
            const leaf = objectDocument(objectSubset(type));
            return backend.watch?.(leaf) ?? planQueryPoll(backend, leaf)?.acquire;
        });
    if (types.some(covered)) parts.push(journal?.watch);
    return together(parts);
}

/** Select one plan for the entire answer. A native view can maintain a
 * correlation even when the provider can't execute it as a finite read.
 * Independent streams for each root would splice different snapshots. */
export function liveQuery(
    backend: OntologyBackendService,
    ir: OntologyIR | undefined,
    document: QueryDocument,
    settings?: Settings & { readonly waitFor?: LiveQueryBatch["completeness"] }
): Stream.Stream<LiveQueryBatch, BackendError> {
    return Stream.suspend(() => {
        const native = backend.liveQuery?.(document, settings);
        // A local maintained view or a remote authority can own the clock.
        // Other providers only see concrete reads at successive instants.
        if (!native) {
            const temporal = planTemporalQuery(document);
            if (temporal) return observeClock(temporal, (bound) => liveQuery(backend, ir, bound, settings));
        }
        const updates = native
            ? waitForProgress(checkedResults(document, native), settings?.waitFor)
            : invalidatedReads(backend, ir, document, settings);
        // Only the consumer can complete an observation. A provider closing
        // normally may otherwise strand a listener waiting for its first proof.
        return Stream.concat(
            updates,
            Stream.fail(
                new BackendError({
                    kind: "Unavailable",
                    operation: "liveQuery",
                    retryable: true,
                    message: "Live query ended. Reopen the observation to refresh.",
                })
            )
        );
    });
}

const activeRead = Context.Reference<Scope.Scope | undefined>("@party-stack/ontology-backend/ActiveRead", {
    defaultValue: () => undefined,
});

/** A watch may cover more data than the query reads. Keep the physical
 * reads of a maintained snapshot live, never the watch's broader filter.
 * A one-shot read uses the caller's ordinary operation scope. */
export const retainQueryDemand = <A, E>(demand: Effect.Effect<A, E, Scope.Scope>) =>
    Effect.flatMap(activeRead, (scope) => (scope ? Scope.provide(demand, scope) : demand));

/** Acquire all wakeups before the first read so writes during that read
 * are buffered. A wake re-evaluates every root in one snapshot. */
function invalidatedReads(
    backend: OntologyBackendService,
    ir: OntologyIR | undefined,
    document: QueryDocument,
    settings?: Settings
): Stream.Stream<LiveQueryBatch, BackendError> {
    const registration = planQueryWatch(ir, document, backend);
    if (!registration) return Stream.fail(unsupported("Cannot observe all query dependencies."));
    const diff = resultChanges();
    return Stream.unwrap(
        Effect.gen(function* () {
            const events = yield* registration;
            const owner = yield* Effect.scope;
            let previous: Scope.Closeable | undefined;
            // Overlap one evaluation. A change in join keys may need different
            // rows. Release obsolete leases as soon as the new read succeeds.
            const read = Effect.gen(function* () {
                const next = yield* Scope.fork(owner);
                const result = yield* Effect.provideService(
                    queryData(backend, document, settings),
                    activeRead,
                    next
                );
                if (previous) yield* Scope.close(previous, Exit.void);
                previous = next;
                return diff(result);
            });
            return Stream.concat(Stream.make(undefined), events).pipe(
                Stream.mapEffect(() => read),
                Stream.filter((batch) => batch.reset || Object.keys(batch.roots).length > 0)
            );
        })
    );
}

/** Per-binding estimates, isolated from the capability cache. Remember only
 * counts from complete first pages, by shape, never literal values or rows.
 * A different literal can have a very different cost, so a hit only chooses
 * the first probe. A full probe invalidates a stale small estimate. */
/** Native fragments are attempted before the common evaluator lowers a
 * selection into independent roots, correlated reads and residual work. */
export function makeOntologyBackend(
    options: Omit<OntologyBackendService, "execute" | "liveQuery" | "watch" | keyof ActionMethods> &
        ActionAdapter &
        QueryAdapter & {
            readonly ir: OntologyIR;
            /** Maximum simultaneous finite requests, shared by all replicas
             * of this backend. Defaults to six. Long-lived watches are exempt. */
            readonly maxConcurrentRequests?: number;
            readonly context?: Record<string, unknown>;
            readonly watch?: Watch;
        }
): OntologyBackendService {
    const {
        ir,
        context,
        execute,
        action: _lookup,
        maxConcurrentRequests,
        supports,
        capabilityKey,
        estimateRows,
        indexes,
        watch,
        liveQuery: maintain,
        ...provider
    } = options.action ? { ...options, ...bindActions(options.ir, options.action) } : options;
    if (maxConcurrentRequests !== undefined && provider.requestBudget !== undefined)
        throw new TypeError("A shared transport already defines maxConcurrentRequests.");
    const requests = provider.requestBudget ?? requestBudget(maxConcurrentRequests);
    const planner = queryPlanner({ supports, capabilityKey, estimateRows, indexes });
    const support = planner.support;
    const planScan = (
        subset: ObjectSubset,
        select: readonly string[] | undefined,
        allowance?: Parameters<ObjectReader>[2],
        boundedByKeys = false
    ): ReturnType<ObjectReader> => {
        const budget = allowance?.maxRows ?? Infinity;
        const overLimit = () =>
            readLimitExceeded({
                operation: "query",
                subject: "This read of " + subset.from.source.objectType,
                budget,
                limits: allowance!.limits,
                reason: "The source needs more candidates to evaluate the requested filter, order or cursor.",
            });
        for (const requested of candidates(subset)) {
            for (const columns of select ? [select, undefined] : [undefined]) {
                const fragment = objectDocument(requested, columns);
                const decision = support(fragment);
                if (decision?.execute === "unsupported") continue;
                if (decision?.execute === "inexact") {
                    // A native projection may have dropped the values needed
                    // for the residual. Only the physical reader can supply candidates.
                    if (!requested.where) continue;
                    if (requested.page && decision.candidatePaging !== "cursor") continue;
                }
                const load = (
                    part: ObjectSubset,
                    projected: readonly string[] | undefined,
                    remaining?: Parameters<ObjectReader>[2]
                ): ReturnType<ObjectReader> | undefined => {
                    const answer = execute(objectDocument(part, projected), {
                        coverage: true,
                        readLimits: remaining?.limits,
                        maxRows: remaining?.maxRows,
                    });
                    if (!answer) return;
                    const pk = ir.objectTypes.find((o) => o.name === part.from.source.objectType)?.primaryKey;
                    return answer.pipe(
                        Effect.flatMap((result) => {
                            if (decision?.execute === "inexact" && !result.coverage)
                                return Effect.fail(
                                    new BackendError({
                                        operation: "query",
                                        kind: "InvalidResponse",
                                        message: "Inexact candidates require coverage evidence.",
                                        retryable: false,
                                    })
                                );
                            return objectSnapshot(result, projected, pk);
                        })
                    );
                };
                // A widened physical shape still spends the logical request's budget.
                // Even an adapter with default limits may be asked to read less.
                // An unbounded read must prove exhaustion within one extra row.
                const fetch = (part: ObjectSubset, spent = 0): ReturnType<ObjectReader> | undefined => {
                    if (!allowance) return load(part, columns);
                    if (budget === Infinity) return load(part, columns, allowance);
                    const remaining = budget - spent;
                    if (remaining < 0) return Effect.fail(overLimit());
                    // An exact named-key lookup already proves its upper bound. An
                    // artificial page would prevent providers using batch ID lookups.
                    const bounded = boundedByKeys && part === subset && decision?.execute !== "inexact";
                    const probe =
                        !bounded && part.page?.limit === undefined && remaining < Number.MAX_SAFE_INTEGER;
                    const physical: ObjectSubset = probe
                        ? { ...part, page: { ...part.page, limit: remaining + 1 } }
                        : part;
                    if (probe && support(objectDocument(physical, columns))?.execute === "unsupported")
                        return Effect.fail(overLimit());
                    return load(physical, columns, { limits: allowance.limits, maxRows: remaining })?.pipe(
                        Effect.flatMap((snapshot) => {
                            const fetched = fetchedCount(snapshot);
                            // A counting adapter may have used its single overflow probe
                            // beyond the last required match. It owns that proof.
                            if (
                                fetched > remaining &&
                                (!provider.readLimits ||
                                    part.page?.limit === undefined ||
                                    fetched > remaining + 1 ||
                                    snapshot.scannedThrough)
                            )
                                return Effect.fail(overLimit());
                            if (
                                probe &&
                                snapshot.fulfilledSubset &&
                                equalValues(snapshot.fulfilledSubset, physical)
                            )
                                return Effect.succeed({ ...snapshot, fulfilledSubset: part });
                            return Effect.succeed(snapshot);
                        })
                    );
                };
                if (requested !== subset) {
                    const candidate = fetch(requested);
                    if (!candidate) continue;
                    return compileObjectSubset(ir, subset, context).pipe(
                        Effect.andThen(candidate),
                        Effect.map((snapshot) => ({
                            ...snapshot,
                            fulfilledSubset: snapshot.fulfilledSubset ?? requested,
                        }))
                    );
                }
                // Offset counts *matches*, never candidates. Request the prefix
                // and let resolveSubsetSnapshot drop its first matching rows.
                const prefix: ObjectSubset =
                    decision?.execute === "inexact" && subset.page?.offset && subset.page.limit !== 0
                        ? {
                              ...subset,
                              page: {
                                  ...(subset.page.after && { after: subset.page.after }),
                                  ...(subset.page.limit !== undefined && {
                                      limit: subset.page.limit + subset.page.offset,
                                  }),
                              },
                          }
                        : subset;
                const first = fetch(prefix);
                if (!first) continue;
                return first.pipe(
                    Effect.flatMap((snapshot) =>
                        snapshot.scannedThrough
                            ? fillWindow(
                                  ir,
                                  context,
                                  (part, spent) =>
                                      fetch(part, spent) ??
                                      Effect.fail(unsupported("Provider declined a continuation page.")),
                                  budget,
                                  overLimit
                              )(prefix, snapshot)
                            : Effect.succeed(snapshot)
                    ),
                    Effect.map((snapshot) =>
                        prefix === subset || snapshot.fulfilledSubset
                            ? snapshot
                            : { ...snapshot, fulfilledSubset: prefix }
                    )
                );
            }
        }
        return Effect.fail(unsupported("No supported object query."));
    };
    const read = (
        subset: ObjectSubset,
        select: readonly string[] | undefined,
        requested?: ReadLimits,
        residualRows?: number
    ): ReturnType<ObjectReader> => {
        const limits = intersectReadLimits(provider.readLimits, requested);
        if (!limits || (limits.maxOverfetchFactor === Infinity && limits.maxUnboundedRows === Infinity))
            return planScan(subset, select);
        const valid = resolveReadLimits(limits);
        if (valid instanceof BackendError) return Effect.fail(valid);
        return compileObjectSubset(ir, subset, context).pipe(
            Effect.flatMap(({ objectType, query }) => {
                const pk = ir.objectTypes.find((o) => o.name === objectType)?.primaryKey;
                if (!pk) return Effect.fail(unsupported("Unknown object type."));
                if (query?.limit === 0) return Effect.succeed({ rows: [], complete: true, fetchedRows: 0 });
                const extent = requestedRows(query, pk);
                const maxRows = readBudget(limits, residualRows ?? extent);
                return planScan(
                    subset,
                    select,
                    { limits, maxRows },
                    query?.limit === undefined && extent <= maxRows
                );
            })
        );
    };
    const readerFor = (limits?: ReadLimits) => {
        const aggregate: NonNullable<QueryReader["aggregate"]> = (objectType, query) => {
            const doc = aggregateDocument(objectType, query);
            if ((support(doc)?.execute ?? "exact") !== "exact") return Effect.succeed(undefined);
            const result = execute(doc, { readLimits: intersectReadLimits(provider.readLimits, limits) });
            return result
                ? result.pipe(Effect.flatMap((value) => aggregateSnapshot(query, value)))
                : Effect.succeed(undefined);
        };
        return planner.reader(
            subsetReader(ir, aggregate, (subset, columns, residualRows) =>
                read(subset, columns, limits, residualRows)
            )
        );
    };
    const sharedReader = readerFor();
    const planWatch: Watch = (document) => {
        if (!watch) return;
        if (support(document)?.watch !== "unsupported") return watch(document);
        if (document.select.length > 1)
            return together(document.select.map((item) => planWatch({ ...document, select: [item] })));
        const leaf = objectRead(document);
        if (!leaf) {
            const types = queryObjectTypes(ir, document);
            return types && together(types.map((type) => planWatch(objectDocument(objectSubset(type)))));
        }
        for (const part of candidates(leaf.subset)) {
            const candidate = objectDocument(part);
            if (support(candidate)?.watch === "exact") return watch(candidate);
        }
        return;
    };
    const run: DocumentQuery = (document, settings) => {
        const reader = settings?.readLimits ? readerFor(settings.readLimits) : sharedReader;
        return executeQuery(document, {
            reader: {
                ...reader,
                ...aggregateKeyHints(reader.aggregate!),
            },
            context,
            inputs: settings?.inputs,
            aggregation: "pushdown",
            pushdown: planner.fragments((fragment, inputs) =>
                execute(fragment, {
                    inputs,
                    readLimits: intersectReadLimits(provider.readLimits, settings?.readLimits),
                })?.pipe(Effect.map((result) => result.data))
            ),
        }).pipe(Effect.map((result) => result.value));
    };
    return {
        ...provider,
        requestBudget: requests,
        // Acquire at the finite request boundary, including ordinary direct
        // calls. Keep support probes synchronous and watches permit-free.
        applyAction: (request) => requests.dispatch(Effect.suspend(() => provider.applyAction(request))),
        executeFunction: (...args) => requests.run(Effect.suspend(() => provider.executeFunction(...args))),
        validateAction:
            provider.validateAction &&
            ((...args) => requests.run(Effect.suspend(() => provider.validateAction!(...args)))),
        resolveActionParameters:
            provider.resolveActionParameters &&
            ((...args) => requests.run(Effect.suspend(() => provider.resolveActionParameters!(...args)))),
        changes: provider.changes && {
            ...provider.changes,
            pull: (options) => requests.run(Effect.suspend(() => provider.changes!.pull(options))),
        },
        check:
            provider.check &&
            ((document) => {
                const check = provider.check!(document);
                return check && { ...check, version: requests.run(check.version) };
            }),
        liveQuery:
            maintain &&
            liveQueryHandler(
                validateMaintenance(ir, maintain, provider.readLimits),
                "acknowledge" in maintain && maintain.acknowledge
                    ? { open: maintain, acknowledge: maintain.acknowledge }
                    : undefined
            ),
        watch: watch && planWatch,
        // One planner decision serves the local evaluator and surrounding
        // layers. Never promote an inexact candidate scan to a projection.
        supports: (document) => {
            const choice = support(document);
            return {
                ...choice,
                execute: choice?.execute ?? "exact",
                watch: watch ? (choice?.watch ?? "exact") : "unsupported",
            };
        },
        execute: (document, settings) =>
            requests.run(
                Effect.suspend(() =>
                    settings?.coverage
                        ? coverageSelection(document, settings).pipe(
                              Effect.flatMap((subset) => read(subset, undefined, settings.readLimits)),
                              Effect.map((snapshot) => objectResult(snapshot))
                          )
                        : run(document, settings).pipe(Effect.map((data) => ({ data })))
                )
            ),
    };
}

/** Resolve now exactly once per read. Watches cover the underlying objects,
 * including future matches that are absent from today's answer. */
export function planScheduledRead<Row>(
    execute: DocumentQuery,
    ir: OntologyIR,
    document: QueryDocument,
    project: (value: Record<string, unknown>) => readonly Row[],
    inputs?: Record<string, unknown>
) {
    const temporal = planTemporalQuery(document);
    const read = (
        query: QueryDocument
    ): Effect.Effect<{ rows: readonly Row[]; next?: number }, BackendError | RuntimeError> =>
        execute(query, inputs ? { inputs } : undefined).pipe(
            Effect.map((value) => ({ rows: project(value) }))
        );
    if (!temporal) return { read: read(document), incremental: true, watch: document };
    const dependencies = queryObjectTypes(ir, temporal.at(0));
    return {
        read: Effect.gen(function* () {
            const ms = yield* Clock.currentTimeMillis;
            const result = yield* execute(temporal.at(ms), inputs ? { inputs } : undefined);
            const { visible, next } = yield* Effect.try({
                try: () => temporal.unpack(result, ms),
                catch: (cause) => new RuntimeError({ operation: "query.boundary", cause }),
            });
            return { rows: project(visible), next };
        }),
        watch: dependencies?.length
            ? objectDocument(dependencies.map((type) => objectSubset(type)))
            : undefined,
    };
}
