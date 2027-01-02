import { planTemporalQuery, type TemporalQueryPlan } from "@party-stack/ontology-spec/query/ir";
import { Effect, Queue, Stream, type Scope } from "effect";
import { CurrentExecutionContext } from "../policy.js";
import { policyDependencies } from "../policy/planner.js";
import { queryObjectTypes } from "../query.js";
import { resultChanges } from "../queryChanges.js";
import { observeClock } from "../queryClock.js";
import { validateMaintenance } from "../queryPlanner.js";
import { objectDocument } from "../queryPlanner.js";
import { objectSubset } from "../subset.js";
import {
    committedQuery,
    maintainedResults,
    mergeWrites,
    type QueryWrites,
    type QueryMaintenance,
} from "./committed.js";
import { shareReads } from "./shared.js";
import type { BackendError } from "../errors.js";
import type { OwnedStorageService } from "../owned.js";
import type { BackendQuery, MaintainQuery } from "../query.js";
import type { Projection } from "./authorized.js";
import type { InputSource } from "./inputPlan.js";
import type { OntologyIR, QueryDocument } from "@party-stack/ontology-spec";

export function maintainFromStorage(storage: OwnedStorageService, source: InputSource): QueryMaintenance {
    return (document, compile) => {
        const maintain = compile(source);
        return (changes) =>
            storage.read(
                (tx) => Effect.flatMap(changes, (writes) => maintain({ ir: source.ir, ...tx }, writes)),
                { ir: source.ir, document }
            );
    };
}

/** Host-internal invalidation. Registration precedes the initial read. Take
 * detaches a bounded batch BEFORE starting a snapshot. Later writes remain
 * pending, even when the current read can already see their consequences. */
type Take = () => Effect.Effect<QueryWrites | null, BackendError>;
export type ObserveInputs = (
    document: QueryDocument
) =>
    | ((
          wake: (error?: BackendError) => Effect.Effect<void>
      ) => Effect.Effect<Take, BackendError, Scope.Scope>)
    | undefined;

/** Readers receive the union through the start of their snapshot. A
 * simultaneous write remains queued for the next pass as well. */
export function bufferWrites(wake: Effect.Effect<void>) {
    let pending: QueryWrites | null = [];
    const append = (writes: QueryWrites | null) =>
        Effect.suspend(() => {
            pending = mergeWrites(pending, writes) ?? null;
            return wake;
        });
    const take = () => {
        const batch = pending;
        pending = [];
        return Effect.sync(() => mergeWrites(batch, pending) ?? null);
    };
    return { append, take };
}

export function storageInputs(storage: OwnedStorageService): ObserveInputs {
    return (document) => (wake) =>
        Effect.gen(function* () {
            const { append, take } = bufferWrites(wake());
            yield* storage.observeWrites(document, { afterCommit: append });
            return take;
        });
}

/** A parent cannot interpret private table names as visible keys. Translate
 * through the child's authorized reader before handing any batch upward.
 * No private journal, cursor or row value is exported. */
export function liveProjection(
    source: OwnedStorageService | ObserveInputs,
    query: BackendQuery,
    projection: Projection,
    maintain: QueryMaintenance
) {
    const { ir, visible } = projection;
    // An owned store already expands dependencies. A composition must also
    // observe grants connecting two otherwise independent child ontologies.
    const inputs: ObserveInputs =
        typeof source === "function"
            ? (document) => {
                  const names = queryObjectTypes(ir, document);
                  if (!names?.length) return;
                  const dependencies = new Set(names.flatMap((name) => policyDependencies(ir, name)));
                  return source(objectDocument([...dependencies].map((name) => objectSubset(name))));
              }
            : storageInputs(source);
    const projected: ObserveInputs = (document) => {
        const observe = inputs(document);
        if (!observe) return;
        return (wake) =>
            Effect.map(observe(wake), (take) => {
                const project = maintain(document, () => (_, writes) => Effect.succeed(writes));
                return () => {
                    const batch = take();
                    return Effect.flatMap(batch, (writes) =>
                        writes?.length
                            ? Effect.map(project(Effect.succeed(writes)), (mapped) => mapped ?? null)
                            : Effect.succeed(writes)
                    );
                };
            });
    };
    return {
        observe: projected,
        liveQuery: liveFromInputs(
            inputs,
            query,
            visible,
            Effect.succeed(maintain),
            typeof source === "function" ? undefined : shareReads(source, projection, maintain)
        ),
    };
}

export function liveFromStorage(
    storage: OwnedStorageService,
    query: BackendQuery,
    source: InputSource
): MaintainQuery {
    return liveFromInputs(
        storageInputs(storage),
        query,
        source.ir,
        Effect.map(CurrentExecutionContext, (context) =>
            maintainFromStorage(storage, { ...source, context: context ?? source.context })
        )
    );
}

/** Live and durable readers share an incremental plan. A scoped reader
 * buffers only dirty identities and wakes after commit. It needs neither a
 * receipt nor a journal. A projected view supplies its own authorized reader. */
function liveFromInputs(
    observe: ObserveInputs,
    query: BackendQuery,
    ir: OntologyIR,
    open: Effect.Effect<QueryMaintenance>,
    shared?: MaintainQuery
): MaintainQuery {
    const subscribe = (
        document: QueryDocument,
        settings: Parameters<MaintainQuery>[1],
        acquire: NonNullable<ReturnType<ObserveInputs>>,
        clock?: TemporalQueryPlan
    ) =>
        Stream.unwrap(
            Effect.gen(function* () {
                const queue = yield* Queue.sliding<void>(1);
                const wake = Effect.asVoid(Queue.offer(queue, undefined));
                const plan = yield* open;
                const maintain = plan(clock?.dependencies ?? document, (source) =>
                    committedQuery(source, document, settings?.inputs)
                );
                const diff = resultChanges();
                let failed: BackendError | undefined;
                const take = yield* acquire((error) =>
                    Effect.suspend(() => {
                        failed ??= error;
                        return wake;
                    })
                );
                let first = true;
                let incremental = true;
                const read = Effect.gen(function* () {
                    if (failed) return yield* failed;
                    const batch = take();
                    if (incremental) {
                        const result = yield* maintain(first ? Effect.succeed(null) : batch);
                        first = false;
                        if (result) return result;
                        if (clock) return;
                        incremental = false;
                    }
                    return { batch: diff((yield* query(document, settings)).data) };
                });
                return maintainedResults(Queue.take(queue), read);
            })
        );
    return (document, settings) => {
        const clock = planTemporalQuery(document);
        const openValidated: MaintainQuery = (_, bound) => {
            if (bound?.readLimits) return;
            const acquire = observe(clock?.dependencies ?? document);
            if (!acquire) return;
            const maintained = subscribe(document, bound, acquire, clock);
            if (!clock) {
                const view = shared?.(document, bound);
                return view ? Stream.concat(view, maintained) : maintained;
            }
            // Dynamic masks and residual predicates require the general
            // executor. Release the incremental reader before opening it.
            return Stream.concat(
                maintained,
                observeClock(clock, (snapshot) => subscribe(snapshot, bound, acquire))
            );
        };
        return validateMaintenance(ir, openValidated)(clock?.snapshot(0) ?? document, settings);
    };
}
