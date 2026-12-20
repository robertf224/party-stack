import { BackendError, type OntologyBackendService } from "@party-stack/ontology-backend";
import {
    boundedReader,
    observeQuery,
    executeQuery,
    referenceKeyHints,
} from "@party-stack/ontology-backend/query";
import { type CompiledSubset } from "@party-stack/ontology-backend/subset";
import { equalValues } from "@party-stack/ontology-spec/query/ir";
import { evaluateQuery } from "@party-stack/ontology-storage";
import { afterCursor } from "@party-stack/ontology-storage/query";
import { Table } from "@party-stack/ontology-storage/tables";
import { Effect, Exit, Fiber, Option, Predicate, Queue, Scope, Stream } from "effect";
import { flatQuery } from "./flatQuery.js";
import { materializeQuery, resultChanges, type LiveQueryBatch } from "./queryChanges.js";
import { complete, local, progress, sameProgress, satisfies, type QueryProgress } from "./queryProgress.js";
import { queryRows } from "./queryRows.js";
import { outboxOntology, pendingActionRecord } from "./systemOntology.js";
import type { ReplicaService as KernelService } from "./engine.js";
import type { ReplicaService } from "./service.js";
import type { QueryExecutionOptions, QueryReader } from "@party-stack/ontology-backend/query";
import type { QueryDocument } from "@party-stack/ontology-spec";
import type { Key } from "@party-stack/ontology-storage";

type Rows = Effect.Success<ReturnType<QueryReader["loadSubset"]>>;
/** One subset the query reads, held and kept current for as long as it reads it. */
interface Dependency {
    readonly scope: Scope.Closeable;
    /** Its rows once loaded, replaced only when they change, so evaluations compare it by identity. */
    answer?: Exit.Exit<Rows, BackendError>;
    /** The replica's visible revision the answer reflects. */
    revision: number;
    covered?: boolean;
}
const subsets = Table.make<CompiledSubset>({ name: "observed-subset" });

/** How long changes can keep replacing a result before it is shown: edits that keep arriving, or a
 * commit that some subsets do not reflect yet. Then it is shown as read, and corrected by the next,
 * so a steady stream of edits cannot starve it. Rows still loading are waited for regardless. */
const patienceMs = 250;

// A group anywhere in the document makes it one source result. Mixing in
// separately observed local roots would splice together different snapshots.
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
    readonly inputs?: Record<string, unknown>;
    /** Committed reads the source directly. Replica acquires coverage for visible rows,
     * including pending edits. Local evaluates over resident rows only, even if incomplete.
     * Finite reads default to committed. Live reads default to replica except for groups. */
    readonly readFrom?: "committed" | "replica" | "local";
    /** Minimum proof for the first result. Once shown, a view keeps receiving
     * changes even when edits or invalidation temporarily weaken that proof. */
    readonly waitFor?: QueryProgress["completeness"];
    /** Persist bounded replica input membership for fast reopen. Rebuild on
     * history gaps. This neither pins rows nor guarantees an event history. */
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
    options: LiveQueryOptions = {}
) {
    if (!options.readFrom || options.readFrom === "committed")
        return backend.query(document, { inputs: options.inputs });
    return materializeQuery(liveQuery(replica, backend, document, options)).pipe(
        Stream.runHead,
        Effect.flatMap((head) => (Option.isSome(head) ? Effect.succeed(head.value) : Effect.interrupt))
    );
}

export function liveQuery(
    replica: ReplicaService,
    backend: OntologyBackendService,
    document: QueryDocument,
    options: LiveQueryOptions = {}
): Stream.Stream<LiveQueryBatch, BackendError> {
    if (options.readFrom === "local" && options.waitFor && options.waitFor !== "local")
        return Stream.fail(
            new BackendError({
                operation: "query",
                kind: "InvalidRequest",
                retryable: false,
                message: "A local-only read cannot wait for upstream coverage. Use readFrom: 'replica'.",
            })
        );
    if (options.readFrom === "committed" || (!options.readFrom && hasGroup(document.select)))
        return Stream.suspend(() => {
            const diff = resultChanges();
            return observeQuery(backend, replica.ir, document, { inputs: options.inputs }).pipe(
                Stream.map((value) => diff(value))
            );
        });
    if (options.readFrom === "replica" && hasGroup(document.select))
        return Stream.fail(
            new BackendError({
                operation: "query",
                kind: "NotImplemented",
                retryable: false,
                message:
                    "Pull-through cannot group rows. Use committed for source aggregates or local for resident rows.",
            })
        );
    return Stream.unwrap(
        Effect.map(
            flatQuery(replica, document, options, backend.readLimits),
            (direct) =>
                direct ??
                Stream.callback<LiveQueryBatch, BackendError>((queue) =>
                    observe(replica, backend, document, options, (result) => Queue.offer(queue, result))
                )
        )
    );
}

const observe = Effect.fnUntraced(function* (
    replica: ReplicaService,
    backend: OntologyBackendService,
    document: QueryDocument,
    options: LiveQueryOptions,
    publish: (result: LiveQueryBatch) => Effect.Effect<boolean>
) {
    const localOnly = options.readFrom === "local";
    const owner = yield* Effect.scope;
    const context = yield* Effect.context<never>();
    const hints = localOnly ? undefined : referenceKeyHints(replica.query);
    const primaryKeys = new Map(replica.ir.objectTypes.map((type) => [type.name, type.primaryKey]));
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

    const depend = (...[objectType, query, , probe]: Parameters<QueryReader["loadSubset"]>): Dependency => {
        const key = subsets.encode({ objectType, query });
        const held = dependencies.get(key);
        if (held) return held;
        const dependency: Dependency = { scope: Scope.forkUnsafe(owner), revision: -1 };
        dependencies.set(key, dependency);
        let rows: Rows | undefined;
        Stream.runForEach(queryRows(replica, { objectType, query }, options, probe), (batch) =>
            Effect.sync(() => {
                let next = batch.rows;
                if (!batch.reset && rows && !batch.removed.length && !batch.rows.length) next = rows;
                else if (!batch.reset && rows) {
                    const merged = new Map(rows.map((row) => [row.key, row]));
                    for (const key of batch.removed) merged.delete(key);
                    for (const row of batch.rows) merged.set(row.key, row);
                    next = evaluateQuery([...merged.values()], { orderBy: query?.orderBy });
                }
                const covered =
                    progress(batch.evidence, query?.limit, (cursor) => {
                        const i = next.findIndex((row) => afterCursor(row, { ...query, after: cursor }));
                        return i < 0 ? next.length : i;
                    }).completeness === "complete";
                if (!rows || dependency.covered !== covered || (next !== rows && !equalValues(rows, next)))
                    dependency.answer = Exit.succeed((rows = next));
                dependency.covered = covered;
                dependency.revision = batch.revision;
                changed();
            })
        ).pipe(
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
    let used = new Map<Dependency, Exit.Exit<Rows, BackendError>>();
    const stale = () => [...used].some(([dependency, answer]) => dependency.answer !== answer);
    const settled = () => {
        const revisions = new Set<number>();
        for (const { answer, revision } of used.keys()) {
            if (Exit.isFailure(answer!)) return true;
            revisions.add(revision);
        }
        return revisions.size < 2;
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
            const requested = new Set<Dependency>();
            const read: QueryReader["loadSubset"] = Effect.fnUntraced(
                function* (objectType, query, select, probe) {
                    const dependency = depend(objectType, query, select, probe);
                    requested.add(dependency);
                    yield* until(() => dependency.answer !== undefined);
                    // One evaluation reads a subset once, however often it asks for it.
                    const answer = used.get(dependency) ?? dependency.answer!;
                    used.set(dependency, answer);
                    return yield* answer;
                }
            );
            const identities = new WeakMap<object, readonly Key[]>();
            const execution: QueryExecutionOptions = {
                onRows: (values, keys) => identities.set(values, keys),
                reader: boundedReader(
                    {
                        ir: replica.ir,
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
                    localOnly ? undefined : backend.readLimits
                ),
                context: replica.context,
                inputs: options.inputs,
                inputDefinitions: document.inputs,
                // Grouping upstream rows here would first download every row the query matches.
                aggregation: localOnly ? "evaluate" : "pushdown",
            };
            const result = yield* Effect.raceFirst(
                Effect.exit(executeQuery(document, execution)),
                // A later edit can make a stalled load irrelevant even after the deadline.
                // Give slower reads more time on each retry under continuous edits.
                until(stale).pipe(Effect.andThen(() => (overdue ? Effect.sleep(grace) : Effect.void)))
            );
            if (result) yield* until(() => overdue || stale() || settled());
            if (!result || (stale() && !(overdue && Exit.isSuccess(result)))) {
                if (!result && overdue) grace = Math.min(grace * 2, 30_000);
                yield* release((dependency) => !dependency.answer && !requested.has(dependency));
                continue;
            }
            const { value } = yield* result;
            mixed = !settled();
            const revision = !mixed && !stale() ? used.keys().next().value?.revision : undefined;
            // A prefix on one input doesn't imply a prefix after a join,
            // aggregate, custom order or correlated predicate.
            const evidence =
                !localOnly && settled() && !stale() && [...used.keys()].every((d) => d.covered)
                    ? complete
                    : local;
            if (published || !options.waitFor || satisfies(evidence, options.waitFor)) {
                const update = diff(value, identities, revision, evidence);
                if (update.reset || Object.keys(update.roots).length || !sameProgress(published, evidence))
                    yield* publish(update);
                published = evidence;
            }
            break;
        }
        yield* Fiber.interrupt(patience);
        yield* release((dependency) => !used.has(dependency));
        // An overdue mixed view may become coherent without any input
        // value changing. Re-evaluate the proof when the revisions meet.
        yield* until(() => stale() || (mixed && settled()));
    }
});
