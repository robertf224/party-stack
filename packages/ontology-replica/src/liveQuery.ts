import { BackendError, type OntologyBackendService } from "@party-stack/ontology-backend";
import {
    boundedReader,
    liveQuery as committedLiveQuery,
    executeQuery,
    referenceKeyHints,
    waitForQueryBoundary,
} from "@party-stack/ontology-backend/query";
import {
    materializeQuery,
    queryMaterializer,
    resultChanges,
    type LiveQueryBatch,
} from "@party-stack/ontology-backend/query";
import {
    completeProgress as complete,
    localProgress as local,
    sameProgress,
    satisfiesQuery as satisfies,
    type QueryProgress,
} from "@party-stack/ontology-backend/query";
import { planIncremental, QueryInput, type BoundedInput } from "@party-stack/ontology-backend/query";
import { type CompiledSubset } from "@party-stack/ontology-backend/subset";
import { planTemporalQuery, type TemporalQueryPlan } from "@party-stack/ontology-spec/query/ir";
import { evaluateQuery } from "@party-stack/ontology-storage";
import { Table } from "@party-stack/ontology-storage/tables";
import { Clock, Effect, Exit, Fiber, Option, Predicate, Queue, Scope, Stream } from "effect";
import { planContent, contentError, contentLifetime, type ContentCache } from "./attachments/content.js";
import { flatQuery } from "./flatQuery.js";
import { replicaController } from "./internal.js";
import { queryRows } from "./queryRows.js";
import { querySources, type ReplicaSources, type QuerySources } from "./sources.js";
import { outboxOntology, pendingActionRecord } from "./systemOntology.js";
import type { ReplicaService as KernelService } from "./engine.js";
import type { ReplicaService } from "./service.js";
import type { QueryExecutionOptions, QueryReader } from "@party-stack/ontology-backend/query";
import type { QueryDocument } from "@party-stack/ontology-spec";
import type { Key } from "@party-stack/ontology-storage";

/** One subset the query reads, held and kept current for as long as it reads it. */
interface Dependency {
    readonly source: number;
    readonly scope: Scope.Closeable;
    /** Its rows once loaded, replaced only when they change, so evaluations compare it by identity. */
    answer?: Exit.Exit<QueryInput, BackendError>;
    /** The replica's visible revision the answer reflects. */
    revision: number;
    covered?: boolean;
}
const subsets = Table.make<CompiledSubset>({ name: "observed-subset" });

/** How long changes can keep replacing a result before it is shown: edits that keep arriving, or a
 * commit that some subsets do not reflect yet. Then it is shown as read, and corrected by the next,
 * so a steady stream of edits cannot starve it. Rows still loading are waited for regardless. */
const patienceMs = 250;

// Default single-authority groups to committed reads so a count never
// downloads every input implicitly. Explicit replica reads and named joins
// maintain the entire document from covered inputs, including predictions.
function hasGroup(node: unknown): boolean {
    if (Array.isArray(node)) return node.some(hasGroup);
    if (!Predicate.isObject(node) || (Predicate.hasProperty(node, "kind") && node.kind === "literal"))
        return false;
    return (
        (Predicate.hasProperty(node, "groupBy") && node.groupBy !== undefined) ||
        Object.values(node).some(hasGroup)
    );
}

export interface LiveQueryOptions {
    /** Bind queryBuilder("alias") to an already authorized replica in this process.
     * Each input maintains independent coverage and a separate revision clock. */
    readonly sources?: ReplicaSources;
    readonly inputs?: Record<string, unknown>;
    /** Committed reads the source directly. Replica acquires coverage for visible rows,
     * including pending edits. Local evaluates over resident rows only, even if incomplete.
     * Finite reads default to committed. Live reads default to replica except for groups. */
    readonly readFrom?: "committed" | "replica" | "local";
    /** Minimum proof for the first result. Once shown, a view keeps receiving
     * changes even when edits or invalidation temporarily weaken that proof. */
    readonly waitFor?: QueryProgress["completeness"];
    /** Checkpoint local membership and supported operators. For a live
     * committed aggregate, retain only its bounded answer. An opt-in
     * waitFor: "local" can reuse that answer offline. The next upstream
     * reset replaces it. No checkpoint pins input rows. */
    readonly checkpoint?: boolean;
}

/** The outbox has a private, read-only projection. Acquiring it retains
 * upstream action interest. An edit to blocked arguments is visible here
 * even if every public summary column stays the same. Never forward an
 * arbitrary document to another replica or store the invocation twice. */
export function outboxQuery(
    engine: KernelService,
    document: QueryDocument,
    inputs?: Record<string, unknown>
) {
    return Stream.unwrap(
        Effect.gen(function* () {
            yield* engine.retainActions();
            const updates = yield* engine.subscribeChanges;
            const diff = resultChanges();
            return Stream.concat(Stream.make(undefined), updates).pipe(
                Stream.mapEffect(() =>
                    Effect.gen(function* () {
                        const rows = (yield* engine.pendingActions).map((entry) => ({
                            key: entry.invocation.id,
                            value: { ...pendingActionRecord(entry), entry },
                        }));
                        const identities = new WeakMap<object, readonly Key[]>();
                        const result = yield* executeQuery(document, {
                            reader: {
                                ir: outboxOntology,
                                loadSubset: (_type, query) => Effect.succeed(evaluateQuery(rows, query)),
                            },
                            inputs,
                            inputDefinitions: document.inputs,
                            onRows: (values, keys) => identities.set(values, keys),
                        });
                        return diff(result.value, identities, undefined, local);
                    })
                ),
                Stream.filter((batch) => batch.reset || Object.keys(batch.roots).length > 0)
            );
        })
    );
}

/** Pull-through is a finite use of the same plan, coverage and predictions as a live view.
 * Closing its scope releases just this reader's demand, including on cancellation. */
export function queryOnce(
    replica: ReplicaService,
    backend: OntologyBackendService,
    document: QueryDocument,
    options: LiveQueryOptions = {},
    cache?: ContentCache
): Effect.Effect<Record<string, unknown>, BackendError> {
    const temporal = planTemporalQuery(document);
    if (temporal)
        return Effect.flatMap(Clock.currentTimeMillis, (at) =>
            queryOnce(replica, backend, temporal.snapshot(at), options, cache)
        );
    if (!options.readFrom || options.readFrom === "committed")
        return Effect.gen(function* () {
            const sources = yield* Effect.try({
                try: () => querySources(replica, backend, options.sources, cache),
                catch: contentError,
            });
            const plan = yield* Effect.try({
                try: () => planContent(replica.ir, document, false, sources.definitions),
                catch: contentError,
            });
            if (!plan && !sources.named && options.checkpoint && options.waitFor === "local") {
                const saved = yield* replicaController(replica).resultCoverage.cached(document, options);
                if (saved) return queryMaterializer().update(saved).data;
            }
            const result = yield* sources.read(plan?.query ?? document, options.inputs);
            if (!plan) return result;
            const demand = plan.collect();
            const value = yield* Effect.try({ try: () => demand.snapshot(result), catch: contentError });
            yield* Effect.scoped(
                Effect.gen(function* () {
                    for (const request of demand.requests.values()) yield* sources.hold(request);
                    yield* sources.load(demand.requests.values(), false);
                })
            );
            return value;
        });
    return materializeQuery(liveQuery(replica, backend, document, options, cache)).pipe(
        Stream.runHead,
        Effect.flatMap((head) => (Option.isSome(head) ? Effect.succeed(head.value) : Effect.interrupt))
    );
}

export function liveQuery(
    replica: ReplicaService,
    backend: OntologyBackendService,
    document: QueryDocument,
    options: LiveQueryOptions = {},
    cache?: ContentCache
): Stream.Stream<LiveQueryBatch, BackendError> {
    return Stream.unwrap(
        Effect.gen(function* () {
            const sources = yield* Effect.try({
                try: () => querySources(replica, backend, options.sources, cache),
                catch: contentError,
            });
            const plan = yield* Effect.try({
                try: () => planContent(replica.ir, document, false, sources.definitions),
                catch: contentError,
            });
            const changes = observeChanges(sources, plan?.query ?? document, options);
            if (!plan) return changes;
            const hold = contentLifetime(yield* Effect.scope, sources);
            return changes.pipe(
                Stream.mapEffect((batch) =>
                    Effect.gen(function* () {
                        const demand = plan.collect();
                        const update = yield* Effect.try({
                            try: () => demand.update(batch),
                            catch: contentError,
                        });
                        const release = yield* hold(demand.members, batch.reset);
                        yield* sources.load(demand.requests.values(), options.readFrom === "local");
                        yield* release;
                        return update;
                    })
                )
            );
        })
    );
}

function observeChanges(
    sources: QuerySources,
    document: QueryDocument,
    options: LiveQueryOptions
): Stream.Stream<LiveQueryBatch, BackendError> {
    const { replica, backend } = sources.primary;
    if (sources.named && options.readFrom === "committed")
        return Stream.fail(
            new BackendError({
                operation: "liveQuery",
                kind: "NotImplemented",
                retryable: false,
                message:
                    "A committed live view requires a single authority. Use replica for cross-ontology reads or local for resident rows.",
            })
        );
    if (options.readFrom === "local" && options.waitFor && options.waitFor !== "local")
        return Stream.fail(
            new BackendError({
                operation: "query",
                kind: "InvalidRequest",
                retryable: false,
                message: "A local-only read cannot wait for upstream coverage. Use readFrom: 'replica'.",
            })
        );
    if (
        options.readFrom === "committed" ||
        (!options.readFrom && !sources.named && hasGroup(document.select))
    )
        return replicaController(replica).resultCoverage.observe(
            document,
            options,
            committedLiveQuery(backend, replica.ir, document, { inputs: options.inputs })
        );
    const temporal = planTemporalQuery(document);
    // A pull-through read must still acquire new demand at each boundary.
    // Local time and edits can instead share one coherent visible snapshot.
    const resident =
        temporal && !sources.named && options.readFrom === "local"
            ? replicaController(replica).residentQuery(document, options.inputs, options.checkpoint)
            : undefined;
    const observations = Stream.unwrap(
        Effect.gen(function* () {
            const plan = temporal
                ? undefined
                : yield* planIncremental(
                      {
                          ir: replica.ir,
                          context: replica.context,
                          sources: sources.definitions,
                          sourceLimits: (name) => sources.resolve(name).backend.readLimits,
                      },
                      document,
                      options.readFrom === undefined ? { ...options, readFrom: "replica" } : options,
                      backend.readLimits
                  );
            if (plan?.kind === "flat")
                return flatQuery(sources.resolve(plan.request.ontology).replica, plan, options);
            const general = Stream.callback<LiveQueryBatch, BackendError>((queue) =>
                observe(
                    sources,
                    document,
                    options,
                    (result) => Queue.offer(queue, result),
                    temporal,
                    plan?.evaluate
                )
            );
            // A flat scan uses a membership checkpoint. Avoid opening a
            // write transaction to discover that there are no operators.
            if (plan && options.checkpoint && !sources.named && options.readFrom === "local")
                return Stream.concat(
                    replicaController(replica).residentQuery(document, options.inputs, true),
                    general
                );
            return general;
        })
    );
    return resident ? Stream.concat(resident, observations) : observations;
}

const observe = Effect.fnUntraced(function* (
    sources: QuerySources,
    document: QueryDocument,
    options: LiveQueryOptions,
    publish: (result: LiveQueryBatch) => Effect.Effect<boolean>,
    temporal?: TemporalQueryPlan,
    incremental?: Extract<
        Effect.Success<ReturnType<typeof planIncremental>>,
        { kind: "relations" }
    >["evaluate"]
) {
    const localOnly = options.readFrom === "local";
    // Reuse the same bound subsets across edits until a clock boundary.
    // Rebinding every millisecond creates fresh demand during a slow load.
    let asOf = temporal ? yield* Clock.currentTimeMillis : 0;
    let bound = temporal?.at(asOf) ?? document;
    let boundary: number | undefined;
    const advance = Effect.gen(function* () {
        asOf = yield* Clock.currentTimeMillis;
        bound = temporal!.at(asOf);
    });
    const owner = yield* Effect.scope;
    const context = yield* Effect.context<never>();
    const plans = sources.list.map(({ id, replica, backend, cache }) => ({
        metadata: cache?.metadata?.(localOnly) ?? (localOnly ? undefined : backend.attachments?.metadata),
        id,
        replica,
        limits: localOnly ? undefined : backend.readLimits,
        hints: localOnly ? undefined : referenceKeyHints(replica.query),
        primaryKeys: new Map(replica.ir.objectTypes.map((type) => [type.name, type.primaryKey])),
    }));
    let published: QueryProgress | undefined;
    const dependencies = new Map<string, Dependency>();
    const waiters = new Set<() => void>();
    const changed = () => {
        for (const check of waiters) check();
    };
    const until = (condition: () => boolean) =>
        Effect.callback<void>((resume) => {
            const check = () => {
                if (!condition()) return;
                waiters.delete(check);
                resume(Effect.void);
            };
            waiters.add(check);
            check();
            return Effect.sync(() => {
                waiters.delete(check);
            });
        });

    // A slow join can be overtaken by an edit on an input it has already
    // read. Hold just that next batch, applying backpressure to the scan.
    // Interrupting an obsolete evaluation or publishing it releases all of
    // its readers. No copies of the other rows, even for a large parent.
    let holding = false;
    const queued = new Map<Dependency, () => void>();
    const resumeInputs = () => {
        holding = false;
        for (const resume of queued.values()) resume();
        queued.clear();
    };
    const scanKeys = new WeakMap<CompiledSubset, string>();
    const depend = (source: number, { scan, probe, retain }: BoundedInput): Dependency => {
        const { query } = scan;
        const key =
            scanKeys.get(scan) ??
            source + ":" + subsets.encode(scan) + (retain ? JSON.stringify(retain) : "");
        if (incremental) scanKeys.set(scan, key);
        const held = dependencies.get(key);
        if (held) return held;
        const dependency: Dependency = { source, scope: Scope.forkUnsafe(owner), revision: -1 };
        dependencies.set(key, dependency);
        const input = new QueryInput(query, retain);
        Stream.runForEach(queryRows(plans[source]!.replica, scan, options, probe), (batch) => {
            const apply = () => {
                const touched = input.apply(batch);
                const covered = input.covered(batch.evidence);
                if (touched || dependency.covered !== covered) dependency.answer = Exit.succeed(input);
                dependency.covered = covered;
                dependency.revision = batch.revision;
                changed();
            };
            if (
                !holding ||
                !used.has(dependency) ||
                (!batch.reset && !batch.rows.length && !batch.removed.length)
            )
                return Effect.sync(apply);
            return Effect.callback<void>((resume) => {
                queued.set(dependency, () => {
                    apply();
                    resume(Effect.void);
                });
                changed();
                return Effect.sync(() => {
                    queued.delete(dependency);
                });
            });
        }).pipe(
            Scope.provide(dependency.scope),
            // Its rows end without a failure only when the replica closes, which ends this query too.
            Effect.onExit((exit) =>
                Effect.sync(() => {
                    dependency.answer = Exit.isFailure(exit) ? Exit.failCause(exit.cause) : Exit.interrupt();
                    changed();
                })
            ),
            Effect.runForkWith(context),
            Fiber.runIn(dependency.scope)
        );
        return dependency;
    };
    const release = (unused: (dependency: Dependency) => boolean) =>
        Effect.forEach(
            [...dependencies].filter(([, dependency]) => unused(dependency)),
            ([key, dependency]) => {
                dependencies.delete(key);
                return Effect.uninterruptible(Scope.close(dependency.scope, Exit.void));
            },
            { concurrency: "unbounded", discard: true }
        );

    const diff = resultChanges();
    // The answers the latest evaluation read.
    let used = new Map<Dependency, Exit.Exit<QueryInput, BackendError>>();
    const stale = () =>
        queued.size > 0 || [...used].some(([dependency, answer]) => dependency.answer !== answer);
    const settled = () => {
        // Revisions are local to an authority. Two distinct replicas at
        // different revisions can each be internally consistent.
        const revisions = new Map<number, number>();
        for (const { source, answer, revision } of used.keys()) {
            if (Exit.isFailure(answer!)) return true;
            const previous = revisions.get(source);
            if (previous !== undefined && previous !== revision) return false;
            revisions.set(source, revision);
        }
        return true;
    };
    for (;;) {
        let overdue = false;
        let mixed = false;
        let grace = patienceMs;
        const patience = yield* Effect.sleep(patienceMs).pipe(
            Effect.andThen(
                Effect.sync(() => {
                    overdue = true;
                    changed();
                })
            ),
            Effect.forkIn(owner)
        );
        for (;;) {
            // One commit can change several subsets. Read all of it or none.
            yield* until(() => overdue || settled());
            used = new Map();
            holding = !!incremental;
            const requested = new Set<Dependency>();
            const input = Effect.fnUntraced(function* (
                request: BoundedInput,
                source = sources.resolve(request.ontology).id
            ) {
                const { check } = request;
                const dependency = depend(source, request);
                requested.add(dependency);
                yield* until(() => dependency.answer !== undefined);
                const answer = used.get(dependency) ?? dependency.answer!;
                used.set(dependency, answer);
                const state = yield* answer;
                const error = check?.(state.current.size);
                if (error) return yield* error;
                return state;
            });
            // Freeze a snapshot per dependency for the general executor. A
            // retry opens a new set. Incremental operators consume only keys
            // touched since the last successfully published evaluation.
            const snapshots = new Map<QueryInput, ReturnType<QueryInput["snapshot"]>>();
            const readers: QueryReader[] = [];
            for (const { id, replica, hints, primaryKeys, limits, metadata } of plans) {
                const read: QueryReader["loadSubset"] = Effect.fnUntraced(
                    function* (objectType, query, _select, probe) {
                        const state = yield* input({ scan: { objectType, query }, probe }, id);
                        const rows = snapshots.get(state) ?? state.snapshot();
                        snapshots.set(state, rows);
                        return rows;
                    }
                );
                readers.push(
                    boundedReader(
                        {
                            ir: replica.ir,
                            metadata,
                            // Offline, only the hints already fetched can help choose a plan.
                            ...((yield* replica.network.online) ? hints : hints?.cached),
                            loadSubset: read,
                            // A primary key names one row, so a window for each key is all of their rows. A
                            // list reads the objects its rows link to together instead of one by one.
                            loadGroupedSubset: (
                                objectType,
                                { path: [name, ...rest] },
                                { where, limit, offset }
                            ) =>
                                !rest.length && name === primaryKeys.get(objectType) && limit !== 0 && !offset
                                    ? read(objectType, { where })
                                    : Effect.succeed(undefined),
                        },
                        limits
                    )
                );
            }
            const identities = new WeakMap<object, readonly Key[]>();
            const execution: QueryExecutionOptions = {
                onRows: (values, keys) => identities.set(values, keys),
                ...sources.execution(readers),
                inputs: options.inputs,
                inputDefinitions: document.inputs,
                // Grouping upstream rows here would first download every row the query matches.
                aggregation: localOnly ? "evaluate" : "pushdown",
            };
            type Commit = (revision: number | undefined, evidence: QueryProgress) => LiveQueryBatch;
            const evaluate: Effect.Effect<Commit, BackendError> = incremental
                ? incremental((request) => input(request)).pipe(
                      Effect.map((commit) => (revision, evidence) => ({
                          revision,
                          ...evidence,
                          reset: !published,
                          roots: commit(),
                      }))
                  )
                : executeQuery(bound, execution).pipe(
                      Effect.flatMap(({ value }) =>
                          Effect.try({
                              try: () => {
                                  const timed = temporal?.unpack(value, asOf);
                                  boundary = timed?.next;
                                  return (revision: number | undefined, evidence: QueryProgress) =>
                                      diff(timed?.visible ?? value, identities, revision, evidence);
                              },
                              catch: () =>
                                  new BackendError({
                                      operation: "liveQuery",
                                      kind: "InvalidResponse",
                                      message: "Invalid next timestamp in a live query.",
                                      retryable: false,
                                  }),
                          })
                      )
                  );
            const result = yield* Effect.raceFirst(
                Effect.exit(evaluate),
                // A later edit can make a stalled load irrelevant even after the deadline.
                // Give slower reads more time on each retry under continuous edits.
                until(stale).pipe(Effect.andThen(() => (overdue ? Effect.sleep(grace) : Effect.void)))
            );
            if (result) yield* until(() => overdue || stale() || settled());
            if (!result || (stale() && !(overdue && Exit.isSuccess(result)))) {
                resumeInputs();
                if (!result && overdue) grace = Math.min(grace * 2, 30_000);
                yield* release((dependency) => !dependency.answer && !requested.has(dependency));
                continue;
            }
            const commit = yield* result;
            // A deadline may have passed while fetching the hidden head.
            // Keep the same patience bound as for data edits under load.
            if (!overdue && boundary !== undefined && boundary <= (yield* Clock.currentTimeMillis)) {
                resumeInputs();
                yield* advance;
                continue;
            }
            mixed = !settled() || stale();
            const revision = !mixed && !sources.named ? used.keys().next().value?.revision : undefined;
            // A prefix on one input doesn't imply a prefix after a join,
            // aggregate, custom order or correlated predicate.
            const evidence =
                !localOnly && !mixed && [...used.keys()].every((d) => d.covered) ? complete : local;
            if (published || !options.waitFor || satisfies(evidence, options.waitFor)) {
                const update = yield* Effect.try({
                    try: () => commit(revision, evidence),
                    catch: (cause) =>
                        new BackendError({
                            operation: "query",
                            kind: "InvalidRequest",
                            message: cause instanceof Error ? cause.message : "Query evaluation failed.",
                            retryable: false,
                        }),
                });
                for (const answer of used.values()) if (Exit.isSuccess(answer)) answer.value.before.clear();
                if (update.reset || Object.keys(update.roots).length || !sameProgress(published, evidence))
                    yield* publish(update);
                published = evidence;
            }
            resumeInputs();
            break;
        }
        yield* Fiber.interrupt(patience);
        yield* release((dependency) => !used.has(dependency));
        // An overdue mixed view may become coherent without any input
        // value changing. Re-evaluate the proof when the revisions meet.
        const invalidated = until(() => stale() || (mixed && settled()));
        if (boundary === undefined) yield* invalidated;
        else {
            yield* Effect.raceFirst(invalidated, waitForQueryBoundary(boundary));
            if ((yield* Clock.currentTimeMillis) >= boundary) yield* advance;
        }
    }
});
