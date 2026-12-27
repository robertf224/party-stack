import { BackendError } from "@party-stack/ontology-backend";
import { and, field, gte, lte } from "@party-stack/ontology-storage";
import { Table, transactionMode } from "@party-stack/ontology-storage/tables";
import { Runtime, RuntimeError } from "@party-stack/runtime";
import { Clock, Effect, Exit, Scope } from "effect";
import { keyPlan } from "./owned.js";
import type { Automation, AutomationHandle, AutomationSnapshot, RunState } from "./types.js";
import type { OntologyStorageError } from "@party-stack/ontology-storage";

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
function merge(a: Changes, b: Changes): Changes {
    if (a === null || b === null) return null;
    if (!a && !b) return;
    if ((a?.length ?? 0) + (b?.length ?? 0) > 512) return null;
    const keys = Array.from(new Set([...(a ?? []), ...(b ?? [])]));
    return keys.reduce((bytes, key) => bytes + key.length, 0) > 16000 ? null : keys;
}
const deadline = field("deadline");
const orderBy = [{ field: deadline }];
const invalid = (reason: string) => new RuntimeError({ operation: "automation", cause: new Error(reason) });
const due = (state: RunState) => Math.max(state.at, state.retryAt ?? 0);
type Attempt = RunState & { signature?: string };
const stored = (state: Attempt) => ({
    ...state,
    deadline: state.status === "completed" || state.status === "failed" ? undefined : due(state),
});
type Progress = ReturnType<typeof stored>;
// Baseline membership has no occurrence, idempotency key, or deadline.
type Membership = Progress | { key: string; revision: string; status: "baseline"; deadline?: never };
const delay = (attempt: number) => Math.min(300_000, 1000 * 2 ** Math.min(9, attempt - 1));

/** One owner per runtime partition. A single alarm can dispatch all automations.
 * This observes current state. A row that enters and leaves between snapshots
 * needs an event log if every intermediate transition matters. */
export const installRule = Effect.fn("Automation.install")(function* <Row, E>(
    definition: Omit<Automation<Row, E>, "key"> & {
        readonly key: (keyof Row & string) | ((row: Row) => string);
    },
    // A release calls a keyed action. Never retry one idempotency key with
    // a *different* body. Also avoid copying any protected inputs into state.
    signature?: (row: Row) => string
): Effect.fn.Return<
    AutomationHandle,
    BackendError | RuntimeError | OntologyStorageError,
    Runtime | Scope.Scope
> {
    const { name, batchSize = 32, query, key } = definition;
    const source = Effect.isEffect(query) ? undefined : query;
    const readQuery: Effect.Effect<AutomationSnapshot<Row>, unknown> = Effect.isEffect(query)
        ? Effect.map(query, (rows) => ({ rows }))
        : query.read;
    const plan = source && keyPlan(source, key);
    const interval = source?.recheckMs;
    if (interval !== undefined && (!Number.isSafeInteger(interval) || interval < 100))
        return yield* invalid("The unconditional query interval must be at least 100 milliseconds.");
    if (!name || !Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 1000)
        return yield* invalid("Choose a stable name and a batch size between 1 and 1000.");
    const { tables, scheduler } = yield* Runtime;
    const runs = Table.make<Membership>({
        name: JSON.stringify(["party-stack:automation:runs", name]),
        keyField: "key",
    });
    const checkpoint = (signal: Signal) =>
        tables.put(checkpoints, name, signal).pipe(Effect.andThen(scheduler.refresh));
    const read = (key: string) =>
        tables.get(runs, key).pipe(
            Effect.map((value) => {
                if (!value || value.status === "baseline") return;
                const { deadline: _, signature: _signature, ...state } = value;
                return state;
            })
        );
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
    let executing: number | undefined;
    const mark = Effect.fnUntraced(function* (keys?: readonly string[]) {
        const previous = yield* tables.get(checkpoints, name, { forUpdate: true });
        const seeding = !definition.includeExisting && (!previous || previous.seeding) ? true : undefined;
        const own = executing !== undefined && executing === (yield* Effect.fiberId);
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
    const retry = (key: string) =>
        tables.withTransaction(
            Effect.gen(function* () {
                const state = yield* tables.get(runs, key, { forUpdate: true });
                if (state?.status !== "failed" && state?.status !== "retrying") return false;
                yield* tables.put(runs, key, stored({ ...state, status: "pending", retryAt: undefined }));
                yield* mark([key]);
                return true;
            })
        );
    const execute = Effect.fnUntraced(function* (row: Row, current: Attempt) {
        const digest = signature?.(row);
        if (current.signature !== undefined && digest !== current.signature)
            return yield* tables.put(
                runs,
                current.key,
                stored({ ...current, status: "failed", retryAt: undefined })
            );
        const running: Attempt = {
            ...current,
            status: "running",
            ...(digest && { signature: digest }),
            attempt: current.attempt + 1,
            retryAt: undefined,
        };
        // An interruption between dispatch and acknowledgement reuses this id.
        yield* tables.put(runs, running.key, stored(running));
        executing = yield* Effect.fiberId;
        const result = yield* Effect.suspend(() =>
            definition.run(row, {
                id: running.id,
                key: running.key,
                attempt: running.attempt,
            })
        ).pipe(
            Effect.ensuring(
                Effect.sync(() => {
                    executing = undefined;
                })
            ),
            Effect.result
        );
        let state: Attempt;
        if (result._tag === "Success") state = { ...running, status: "completed", signature: undefined };
        else if (definition.retryable?.(result.failure) === false) state = { ...running, status: "failed" };
        else
            state = {
                ...running,
                status: "retrying",
                retryAt: (yield* Clock.currentTimeMillis) + delay(running.attempt),
            };
        yield* tables.put(runs, running.key, stored(state));
    });
    const claim = tables.withTransaction(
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
            if (!plan || claimed === null) return { keys: undefined };
            const due = yield* tables.query(runs, {
                where: and(gte(deadline, 0), lte(deadline, start)),
                orderBy,
                limit: batchSize,
            });
            return { keys: Array.from(new Set([...(claimed ?? []), ...due.map((item) => item.value.key)])) };
        })
    );
    const membership = Effect.fnUntraced(function* ({ rows, next }: AutomationSnapshot<Row>) {
        if (next !== undefined && (!Number.isSafeInteger(next) || next < 0))
            return yield* invalid("Expected a nonnegative snapshot deadline.");
        const desired = new Map<string, { row: Row; revision: string }>();
        for (const row of rows) {
            const id = typeof key === "function" ? key(row) : row[key];
            const revision = definition.revision?.(row) ?? "";
            if (typeof id !== "string" || !id || desired.has(id) || typeof revision !== "string")
                return yield* invalid("Automation rows require unique nonempty keys and string revisions.");
            desired.set(id, { row, revision });
        }
        return desired;
    });
    const seed = Effect.gen(function* () {
        const baseline = yield* Effect.result(readQuery);
        if (baseline._tag === "Failure") {
            const cause = baseline.failure;
            // A missing service account must not prevent the rest of the
            // installation from opening. Never treat an inaccessible source
            // as empty. Its first authorized read still sets the baseline.
            if (cause instanceof BackendError && (cause.kind === "Forbidden" || cause.retryable)) {
                return yield* tables.withTransaction(
                    Effect.gen(function* () {
                        const signal = yield* tables.get(checkpoints, name, { forUpdate: true });
                        if (signal && !signal.seeding) return;
                        yield* checkpoint({
                            ...signal,
                            seeding: true,
                            at: (yield* Clock.currentTimeMillis) + 60_000,
                        });
                    })
                );
            }
            return yield* new RuntimeError({ operation: "automation.baseline", cause });
        }
        const snapshot = baseline.success;
        const desired = yield* membership(snapshot);
        // Persist even an empty baseline. Keep invalidations that arrived during
        // the read. Until both writes commit there is no source due to dispatch.
        yield* tables.withTransaction(
            Effect.gen(function* () {
                const signal = yield* tables.get(checkpoints, name, { forUpdate: true });
                if (signal && !signal.seeding) return;
                if (desired.size)
                    yield* tables.putMany(
                        runs,
                        Array.from(desired, ([key, { revision }]) => ({
                            key,
                            value: { key, revision, status: "baseline" as const },
                        }))
                    );
                const pending = signal?.pending;
                yield* checkpoint({
                    at: pending === undefined ? yield* nextWake(snapshot.next) : 0,
                    pending,
                });
            })
        );
    });
    const passOnce = Effect.fnUntraced(function* (available: number) {
        const pass = yield* claim;
        if (!pass) return;
        if (pass.seeding) return yield* seed;
        const { keys } = pass;
        const snapshot = yield* keys && plan ? plan.read(keys) : readQuery;
        const desired = yield* membership(snapshot);
        const now = yield* Clock.currentTimeMillis;
        const candidates = yield* tables.transaction((tx) =>
            Effect.gen(function* () {
                const previous = yield* keys ? tx.getMany(runs, keys) : tx.query(runs);
                const states = new Map(previous.map(({ value }) => [value.key, value]));
                const pending: Progress[] = [];
                const changes: { key: string; value: Progress }[] = [];
                const exited: string[] = [];
                for (const key of states.keys()) if (!desired.has(key)) exited.push(key);
                if (exited.length && tx.deleteMany) yield* tx.deleteMany(runs, exited);
                else for (const key of exited) yield* tx.delete(runs, key);
                for (const [key, { row, revision }] of desired) {
                    const previous = states.get(key);
                    if (previous?.status === "baseline" && previous.revision === revision) continue;
                    const last = previous?.status === "baseline" ? undefined : previous;
                    const enteredAt = last?.revision === revision ? last.enteredAt : now;
                    const at = definition.at?.(row, enteredAt) ?? enteredAt;
                    if (!Number.isSafeInteger(at) || at < 0)
                        return yield* invalid("Automation deadlines must be nonnegative epoch milliseconds.");
                    const current =
                        last?.revision === revision
                            ? last.at === at
                                ? last
                                : stored({ ...last, at })
                            : stored({
                                  id: crypto.randomUUID(),
                                  key,
                                  revision,
                                  status: "pending",
                                  attempt: 0,
                                  at,
                                  enteredAt,
                              });
                    if (current !== last) changes.push({ key, value: current });
                    if (current.deadline !== undefined && current.deadline <= now) pending.push(current);
                }
                if (changes.length) yield* tx.putMany(runs, changes);
                return pending;
            })
        );
        candidates.sort((a, b) => due(a) - due(b));
        const dispatch = candidates.slice(0, available);
        for (const state of dispatch) yield* execute(desired.get(state.key)!.row, state);
        return yield* tables.withTransaction(
            Effect.gen(function* () {
                const signal = yield* tables.get(checkpoints, name, { forUpdate: true });
                if (signal?.pending !== undefined) {
                    yield* checkpoint({ at: 0, pending: signal.pending });
                    return dispatch.length;
                }
                const [head] = yield* tables.query(runs, { where: gte(deadline, 0), orderBy, limit: 1 });
                yield* checkpoint({ at: yield* nextWake(snapshot.next, head?.value.deadline) });
            })
        );
    });
    // Actions can immediately enable more work, including a new revision
    // of their own row. Re-read after progress, sharing ONE budget across
    // passes. Continuous unrelated invalidation cannot keep this fiber busy.
    const runDue = Effect.gen(function* () {
        let remaining = batchSize;
        while (remaining > 0) {
            const dispatched = yield* passOnce(remaining);
            if (!dispatched) return;
            remaining -= dispatched;
        }
    });
    yield* tables.ensureIndex(runs, { name: "deadline", field: deadline });
    // The host can catch installation failures and try again in the same
    // scope. Release both the listener and the name on every failed attempt.
    const scope = yield* Scope.fork(yield* Effect.scope);
    yield* Effect.gen(function* () {
        if (plan) yield* plan.observe(mark);
        else if (source) yield* source.observe(invalidate);
        yield* scheduler.register(JSON.stringify(["automation", name]), { next, runDue });
        // First activation has a concrete boundary, even before scheduler.start.
        // A cold owner instead picks up matches that appeared while it was down.
        if (!definition.includeExisting) {
            const signal = yield* tables.get(checkpoints, name);
            if (!signal || signal.seeding) return yield* seed;
        }
        yield* invalidate;
    }).pipe(
        Scope.provide(scope),
        Effect.onExit((exit) => (Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void))
    );
    return { invalidate, retry, state: read };
});

/** Run a local Effect when a key enters the query. */
export const automate = <Row, E>(definition: Automation<Row, E>) => installRule(definition);
