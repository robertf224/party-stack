import { classifyBackendFailure } from "@party-stack/ontology-backend";
import { executeQuery, queryExecutor, referenceKeyHints } from "@party-stack/ontology-backend/query";
import { objectSubset, type CompiledSubset } from "@party-stack/ontology-backend/subset";
import { compileQuery, isTypedQuery } from "@party-stack/ontology-spec/query";
import { equalValues } from "@party-stack/ontology-spec/query/ir";
import { evaluateQuery } from "@party-stack/ontology-storage";
import { Table } from "@party-stack/ontology-storage/tables";
import { Cause, Effect, Exit, Fiber, Scope, Stream } from "effect";
import { viewScopeDependency } from "../runtime/view.js";
import type { LiveOntology } from "./LiveOntology.js";
import type { BackendError } from "@party-stack/ontology-backend";
import type { QueryExecutionOptions, QueryReader } from "@party-stack/ontology-backend/query";
import type { QueryDocument } from "@party-stack/ontology-spec";
import type { AnyTypedQuery, QueryInputs, QueryResult } from "@party-stack/ontology-spec/query";

export interface ObserveQueryOptions<Result> {
    /** Each new result, never before `observeQuery` returns nor after it is unsubscribed. */
    readonly onData: (result: Result) => void;
    /** A failure ends the subscription. Observe the query again to retry it. */
    readonly onError: (error: BackendError) => void;
    readonly inputs?: Record<string, unknown>;
    /** Evaluate only rows already on this device, without acquiring upstream demand. */
    readonly localOnly?: boolean;
}
/** A typed query's options: its inputs are required, and typed, when it reads any. */
export type ObserveTypedQueryOptions<Q> = Omit<ObserveQueryOptions<QueryResult<Q>>, "inputs"> &
    ([QueryInputs<Q>] extends [never] ? { readonly inputs?: never } : { readonly inputs: QueryInputs<Q> });

type Rows = Effect.Success<ReturnType<QueryReader["loadSubset"]>>;
/** One subset the query reads, held and kept current for as long as it reads it. */
interface Dependency {
    readonly scope: Scope.Closeable;
    /** Its rows once loaded, replaced only when they change, so evaluations compare it by identity. */
    answer?: Exit.Exit<Rows, BackendError>;
    /** The replica's visible revision the answer reflects. */
    revision: number;
}
const subsets = Table.make<CompiledSubset>({ name: "observed-subset" });

/** How long changes can keep replacing a result before it is shown: edits that keep arriving, or a
 * commit that some subsets do not reflect yet. Then it is shown as read, and corrected by the next,
 * so a steady stream of edits cannot starve it. Rows still loading are waited for regardless. */
const patienceMs = 250;

const observe = Effect.fnUntraced(function* (
    replica: LiveOntology["replica"],
    document: QueryDocument,
    options: Pick<ObserveQueryOptions<never>, "inputs" | "localOnly">,
    publish: (result: Record<string, unknown>) => void
) {
    const owner = yield* Effect.scope;
    const context = yield* Effect.context<never>();
    const hints = options.localOnly ? undefined : referenceKeyHints(replica.query);
    const primaryKeys = new Map(replica.ir.objectTypes.map((type) => [type.name, type.primaryKey]));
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

    const depend = (...[objectType, query]: Parameters<QueryReader["loadSubset"]>): Dependency => {
        const key = subsets.encode({ objectType, query });
        const held = dependencies.get(key);
        if (held) return held;
        const dependency: Dependency = { scope: Scope.forkUnsafe(owner), revision: -1 };
        dependencies.set(key, dependency);
        const subset = objectSubset(objectType, query);
        let rows: Rows | undefined;
        // Observed only once its demand is ready, so rows still loading are never read as absent.
        replica.demand.acquire(subset, { localOnly: options.localOnly }).pipe(
            Effect.andThen(
                Stream.runForEach(replica.observeSubset(subset), (batch) =>
                    Effect.sync(() => {
                        let next = batch.rows;
                        if (!batch.reset && rows && !batch.removed.length && !batch.rows.length) {
                            // An unrelated commit advances the revision without changing this result.
                            dependency.revision = batch.revision;
                            changed();
                            return;
                        }
                        if (!batch.reset && rows) {
                            const merged = new Map(rows.map((row) => [row.key, row]));
                            for (const key of batch.removed) merged.delete(key);
                            for (const row of batch.rows) merged.set(row.key, row);
                            next = evaluateQuery([...merged.values()], { orderBy: query?.orderBy });
                        }
                        if (!rows || !equalValues(rows, next))
                            dependency.answer = Exit.succeed((rows = next));
                        dependency.revision = batch.revision;
                        changed();
                    })
                )
            ),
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

    let published: Record<string, unknown> | undefined;
    let validated = false;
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
            const read: QueryReader["loadSubset"] = Effect.fnUntraced(function* (objectType, query) {
                const dependency = depend(objectType, query);
                requested.add(dependency);
                yield* until(() => dependency.answer !== undefined);
                // One evaluation reads a subset once, however often it asks for it.
                const answer = used.get(dependency) ?? dependency.answer!;
                used.set(dependency, answer);
                return yield* answer;
            });
            const execution: QueryExecutionOptions = {
                reader: {
                    ir: replica.ir,
                    // Offline, only the hints already fetched can help choose a plan.
                    ...((yield* replica.network.online) ? hints : hints?.cached),
                    loadSubset: read,
                    // A primary key names one row, so a window for each key is all of their rows. A
                    // list reads the objects its rows link to together instead of one by one.
                    loadGroupedSubset: (objectType, { path: [name, ...rest] }, { where, limit, offset }) =>
                        !rest.length && name === primaryKeys.get(objectType) && limit !== 0 && !offset
                            ? read(objectType, { where })
                            : Effect.succeed(undefined),
                },
                context: replica.context,
                inputs: options.inputs,
                inputDefinitions: document.inputs,
                // Grouping upstream rows here would first download every row the query matches.
                aggregation: options.localOnly ? "evaluate" : "pushdown",
            };
            const result = yield* Effect.raceFirst(
                Effect.exit(
                    // `executeQuery` also compiles the whole ontology's schemas to check the inputs,
                    // which do not change.
                    validated ? queryExecutor(execution).run(document) : executeQuery(document, execution)
                ),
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
            validated = true;
            if (!published || !equalValues(published, value)) publish((published = value));
            break;
        }
        yield* Fiber.interrupt(patience);
        yield* release((dependency) => !used.has(dependency));
        yield* until(stale);
    }
});

/**
 * Keeps a query's result current: `onData` gets it once every row it reads has loaded, and again
 * whenever a change to those rows, local optimistic edits included, changes it. The query holds
 * upstream demand for exactly the subsets it reads, which follow the data: a new foreign key loads
 * the rows it names before they count as missing.
 *
 * Takes a typed query from the generated `query`, a record of them, or a Query IR document.
 * A grouped query fails with `NotImplemented` unless `localOnly` is set, rather than loading every
 * row it would group. Returns a function that unsubscribes; cleaning up the ontology also does.
 */
export function observeQuery<const Q extends AnyTypedQuery | Readonly<Record<string, AnyTypedQuery>>>(
    ontology: Pick<LiveOntology, "replica" | "dbClient">,
    query: Q,
    options: ObserveTypedQueryOptions<Q>
): () => void;
export function observeQuery(
    ontology: Pick<LiveOntology, "replica" | "dbClient">,
    document: QueryDocument,
    options: ObserveQueryOptions<Record<string, unknown>>
): () => void;
export function observeQuery(
    ontology: Pick<LiveOntology, "replica" | "dbClient">,
    query: QueryDocument | AnyTypedQuery | Readonly<Record<string, AnyTypedQuery>>,
    options: ObserveQueryOptions<never>
): () => void {
    const view = ontology.dbClient.requireDependency<Scope.Scope>(viewScopeDependency);
    let unsubscribed = false;
    // A closing view cancels its replica's loads as if nobody wanted them. A result read after that
    // could take rows that never arrived for missing ones.
    const active = () => !unsubscribed && view.state._tag !== "Closed";
    const fiber = Effect.yieldNow.pipe(
        // Started after yielding, so a callback can use the returned function.
        Effect.andThen(
            Effect.suspend(() => {
                const { document, unwrap } = isTypedQuery(query)
                    ? compileQuery(query)
                    : { document: query as QueryDocument, unwrap: (result: unknown) => result };
                return observe(ontology.replica, document, options, (result) => {
                    if (active()) options.onData(unwrap(result) as never);
                });
            })
        ),
        Effect.scoped,
        Effect.catchCause((cause) =>
            Effect.sync(() => {
                if (active() && !Cause.hasInterruptsOnly(cause))
                    options.onError(classifyBackendFailure("observeQuery", Cause.squash(cause)));
            })
        ),
        Effect.runFork,
        Fiber.runIn(view)
    );
    return () => {
        unsubscribed = true;
        fiber.interruptUnsafe();
    };
}
