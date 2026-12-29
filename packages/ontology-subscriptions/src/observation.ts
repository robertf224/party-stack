import { mergeWrites, type QueryWrites } from "@party-stack/ontology-backend/query";
import {
    Table,
    transactionMode,
    type TablesService,
    type OntologyStorageError,
} from "@party-stack/ontology-storage/tables";
import { Runtime, RuntimeError, type DeadlineSource } from "@party-stack/runtime";
import { Effect, Clock, Scope, Exit } from "effect";
import type { ObservedQuery } from "./types.js";
import type { BackendError } from "@party-stack/ontology-backend";
// null requires a complete read. An absent change set means only timers are due.
// Keep new invalidations separate until the current query and actions finish.
type Changes = QueryWrites | null | undefined;
export interface Signal {
    /** Changes may arrive while the initial query is still reading. */
    seeding?: boolean;
    /** Only object-owned subscriptions share the indexed deadline source. */
    managedAt?: number;
    at: number | null;
    pending?: Changes;
    claimed?: Changes;
    /** Only this pass can release its recovery wake on clean interruption. */
    lease?: string;
}
export const checkpoints = Table.make<Signal>({ name: "party-stack:automation:checkpoints" });
export const forgetObservation = (tables: TablesService, name: string, managed?: Table<Signal>) =>
    tables.delete(managed ?? checkpoints, name);

const invalid = (reason: string) => new RuntimeError({ operation: "subscription", cause: new Error(reason) });

export const writeCheckpoint =
    (tables: TablesService, refresh: Effect.Effect<void>, name: string, managed: Table<Signal> | undefined) =>
    (signal: Signal) =>
        tables
            .put(
                managed ?? checkpoints,
                name,
                managed ? { ...signal, managedAt: signal.at ?? undefined } : signal
            )
            .pipe(Effect.andThen(refresh));

export const markObservation = Effect.fnUntraced(function* (
    tables: TablesService,
    name: string,
    baseline: boolean,
    managed: Table<Signal> | undefined,
    checkpoint: (signal: Signal) => Effect.Effect<void, OntologyStorageError>,
    keys?: QueryWrites,
    executing?: Set<number>
) {
    const previous = yield* tables.get(managed ?? checkpoints, name, { forUpdate: true });
    if (managed && !previous) return;
    // The first successful authorized read must establish membership, even
    // when the owner was unavailable during installation and writes followed.
    const seeding = previous?.seeding || (baseline && !previous) || undefined;
    const own = executing && executing.size > 0 && executing.has(yield* Effect.fiberId);
    const at = seeding ? (previous?.at ?? null) : own ? (previous?.at ?? 0) : 0;
    if (previous?.pending === null && previous.seeding === seeding && previous.at === at) return;
    yield* checkpoint({
        seeding,
        at,
        pending: mergeWrites(previous?.pending, keys ?? null),
        claimed: previous?.claimed,
        lease: previous?.lease,
    });
});
/** Shared durable observation. The consumer decides whether a snapshot
 * starts individual actions or determines a set of active subscriptions. */
export const observation = Effect.fnUntraced(function* (
    name: string,
    source: Pick<ObservedQuery<unknown>, "observe" | "recheckMs"> | undefined,
    baseline: boolean,
    managed?: Table<Signal>
) {
    const { tables, scheduler } = yield* Runtime;
    const interval = source?.recheckMs;
    if (interval !== undefined && (!Number.isSafeInteger(interval) || interval < 100))
        return yield* invalid("The unconditional query interval must be at least 100 milliseconds.");
    const signals = managed ?? checkpoints;
    const checkpoint = writeCheckpoint(tables, scheduler.refresh, name, managed);
    const next = tables.get(signals, name).pipe(Effect.map((row) => row?.at ?? null));
    const nextWake = (boundary?: number, deadline?: number) =>
        Effect.map(Clock.currentTimeMillis, (now) => {
            const at = Math.min(
                boundary ?? Infinity,
                deadline ?? Infinity,
                interval === undefined ? Infinity : Math.min(Number.MAX_SAFE_INTEGER, now + interval)
            );
            return at === Infinity ? null : at;
        });

    // The firing action's own writes are rechecked before returning. Preserve
    // the recovery alarm until then. An independent writer always requests
    // an immediate wake, even if our own write already dirtied this source.
    const executing = new Set<number>();
    const mark = (keys?: QueryWrites) =>
        markObservation(tables, name, baseline, managed, checkpoint, keys, executing);
    const invalidate = Effect.flatMap(transactionMode(tables), (mode) =>
        mode ? mark() : tables.withTransaction(mark())
    );

    const duringDispatch = <A, E>(effect: Effect.Effect<A, E>) =>
        Effect.gen(function* () {
            const id = yield* Effect.fiberId;
            executing.add(id);
            return yield* effect.pipe(
                Effect.ensuring(
                    Effect.sync(() => {
                        executing.delete(id);
                    })
                )
            );
        });
    const claim = (
        lease: string,
        due?: (start: number) => Effect.Effect<readonly string[], OntologyStorageError>
    ) =>
        tables.withTransaction(
            Effect.gen(function* () {
                const start = yield* Clock.currentTimeMillis;
                const signal = yield* tables.get(signals, name, { forUpdate: true });
                if (signal?.at == null || signal.at > start) return;
                if (signal.seeding) {
                    yield* checkpoint({ ...signal, at: start + 60_000, lease });
                    return { seeding: true as const };
                }
                // Arm a recovery wake before crossing an IO boundary. A new
                // claim after an invalidation supersedes this reader.
                // After interruption, re-read both batches from the last committed
                // state. Only an absent batch means timers alone drove the wake.
                // An explicit null (lost identities) must force a full read.
                const changes = mergeWrites(signal.claimed, signal.pending);
                const claimed = changes === undefined ? [] : changes;
                yield* checkpoint({ at: start + Math.min(interval ?? 60_000, 60_000), claimed, lease });
                return { writes: claimed, due: due && claimed !== null ? yield* due(start) : [] };
            })
        );

    // A hard crash still has the recovery wake. On clean shutdown there is
    // no outstanding action during the read, so a new host can resume now.
    const releaseRead = (lease: string) =>
        tables
            .withTransaction(
                Effect.gen(function* () {
                    const signal = yield* tables.get(signals, name, { forUpdate: true });
                    if (signal?.lease !== lease || signal.at == null) return;
                    yield* checkpoint({ ...signal, at: 0, lease: undefined });
                })
            )
            .pipe(
                Effect.catch(() =>
                    Effect.logWarning("Subscription read will resume at its recovery deadline.")
                )
            );

    const attach = Effect.fnUntraced(function* (
        runDue: DeadlineSource["runDue"],
        init?: {
            seed?: Effect.Effect<void, BackendError | RuntimeError | OntologyStorageError>;
            initial?: Effect.Effect<
                void,
                BackendError | RuntimeError | OntologyStorageError,
                Runtime | Scope.Scope
            >;
        }
    ) {
        const { seed, initial } = init ?? {};
        // The host can catch installation failures and try again in the same
        // scope. Release both the listener and the name on every failed attempt.
        const scope = yield* Scope.fork(yield* Effect.scope);
        yield* Effect.gen(function* () {
            if (source) yield* source.observe(invalidate, mark);
            yield* scheduler.register(JSON.stringify(["subscription", name]), { next, runDue });
            // First activation has a concrete boundary, even before scheduler.start.
            // A cold owner instead picks up matches that appeared while it was down.
            if (seed) {
                const signal = yield* tables.get(signals, name);
                if (!signal || signal.seeding) return yield* seed;
            }
            yield* invalidate;
            if (initial) yield* initial;
        }).pipe(
            Scope.provide(scope),
            Effect.onExit((exit) => (Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void))
        );
    });
    return {
        checkpoint,
        mark,
        invalidate,
        claim,
        releaseRead,
        attach,
        duringDispatch,
        nextWake,
        current: tables.get(signals, name),
        locked: tables.get(signals, name, { forUpdate: true }),
    };
});
