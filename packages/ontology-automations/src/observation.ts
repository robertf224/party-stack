import {
    Table,
    transactionMode,
    type TablesService,
    type OntologyStorageError,
} from "@party-stack/ontology-storage/tables";
import { Runtime, RuntimeError, type DeadlineSource } from "@party-stack/runtime";
import { Effect, Clock, Scope, Exit } from "effect";
import type { AutomationQuery, AutomationHandle } from "./types.js";
import type { BackendError } from "@party-stack/ontology-backend";
// null requires a complete read. An absent change set means only timers are due.
// Keep new invalidations separate until the current query and actions finish.
type Changes = readonly string[] | null | undefined;
interface Signal {
    /** Changes may arrive while the initial query is still reading. */
    seeding?: boolean;
    at: number | null;
    pending?: Changes;
    claimed?: Changes;
}
const checkpoints = Table.make<Signal>({ name: "party-stack:automation:checkpoints" });
export const forgetObservation = (tables: TablesService, name: string) => tables.delete(checkpoints, name);

function merge(a: Changes, b: Changes): Changes {
    if (a === null || b === null) return null;
    if (!a && !b) return;
    if ((a?.length ?? 0) + (b?.length ?? 0) > 512) return null;
    const keys = Array.from(new Set([...(a ?? []), ...(b ?? [])]));
    return keys.reduce((bytes, key) => bytes + key.length, 0) > 16000 ? null : keys;
}
const invalid = (reason: string) => new RuntimeError({ operation: "automation", cause: new Error(reason) });

/** Shared durable observation. The consumer decides whether a snapshot
 * starts individual actions or determines a set of active subscriptions. */
export const observation = Effect.fnUntraced(function* (
    name: string,
    source: Pick<AutomationQuery<unknown>, "observe" | "recheckMs"> | undefined,
    baseline: boolean,
    captureKeys?: (
        f: (keys?: readonly string[]) => AutomationHandle["invalidate"]
    ) => ReturnType<AutomationQuery<unknown>["observe"]>
) {
    const { tables, scheduler } = yield* Runtime;
    const interval = source?.recheckMs;
    if (interval !== undefined && (!Number.isSafeInteger(interval) || interval < 100))
        return yield* invalid("The unconditional query interval must be at least 100 milliseconds.");
    const checkpoint = (signal: Signal) =>
        tables.put(checkpoints, name, signal).pipe(Effect.andThen(scheduler.refresh));
    const next = tables.get(checkpoints, name).pipe(Effect.map((row) => row?.at ?? null));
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
    const mark = Effect.fnUntraced(function* (keys?: readonly string[]) {
        const previous = yield* tables.get(checkpoints, name, { forUpdate: true });
        const seeding = baseline && (!previous || previous.seeding) ? true : undefined;
        const own = executing.size > 0 && executing.has(yield* Effect.fiberId);
        const at = seeding ? (previous?.at ?? null) : own ? (previous?.at ?? 0) : 0;
        if (previous?.pending === null && previous.seeding === seeding && previous.at === at) return;
        yield* checkpoint({
            seeding,
            at,
            pending: merge(previous?.pending, keys ?? null),
            claimed: previous?.claimed,
        });
    });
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
    const claim = (due?: (start: number) => Effect.Effect<readonly string[], OntologyStorageError>) =>
        tables.withTransaction(
            Effect.gen(function* () {
                const start = yield* Clock.currentTimeMillis;
                const signal = yield* tables.get(checkpoints, name, { forUpdate: true });
                if (signal?.at == null || signal.at > start) return;
                if (signal.seeding) {
                    yield* checkpoint({ ...signal, at: start + 60_000 });
                    return { seeding: true as const };
                }
                // Arm a recovery wake before crossing an IO boundary. A later
                // invalidation replaces this lease, even during a slow query.
                const claimed = merge(signal.claimed, signal.pending);
                yield* checkpoint({ at: start + Math.min(interval ?? 60_000, 60_000), claimed });
                const keys =
                    due && claimed !== null
                        ? Array.from(new Set([...(claimed ?? []), ...(yield* due(start))]))
                        : undefined;
                return { keys };
            })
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
            if (captureKeys) yield* captureKeys(mark);
            else if (source) yield* source.observe(invalidate);
            yield* scheduler.register(JSON.stringify(["automation", name]), { next, runDue });
            // First activation has a concrete boundary, even before scheduler.start.
            // A cold owner instead picks up matches that appeared while it was down.
            if (seed) {
                const signal = yield* tables.get(checkpoints, name);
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
        attach,
        duringDispatch,
        nextWake,
        current: tables.get(checkpoints, name),
        locked: tables.get(checkpoints, name, { forUpdate: true }),
    };
});
