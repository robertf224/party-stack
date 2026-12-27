import { BackendError } from "@party-stack/ontology-backend";
import { and, field, gte, lte } from "@party-stack/ontology-storage";
import { Table, type TablesService } from "@party-stack/ontology-storage/tables";
import { Runtime, RuntimeError } from "@party-stack/runtime";
import { Clock, Effect, Scope } from "effect";
import { afterFailure, dispatchMarker, retryTime, type Dispatch } from "./delivery.js";
import { forgetObservation, observation } from "./observation.js";
import { keyPlan } from "./owned.js";
import type { Automation, AutomationHandle, AutomationSnapshot, Occurrence, RunState } from "./types.js";
import type { OntologyStorageError } from "@party-stack/ontology-storage";

const deadline = field("deadline");
const orderBy = [{ field: deadline }];
const invalid = (reason: string) => new RuntimeError({ operation: "automation", cause: new Error(reason) });
const due = (state: RunState) => Math.max(state.at, state.retryAt ?? 0);
type Attempt = RunState & { signature?: string; dispatch?: Dispatch };
const stored = (state: Attempt) => ({
    ...state,
    deadline:
        state.status === "completed" || state.status === "failed" || state.status === "uncertain"
            ? undefined
            : due(state),
});
type Progress = ReturnType<typeof stored>;
// Baseline membership has no occurrence, idempotency key, or deadline.
type Membership = Progress | { key: string; revision: string; status: "baseline"; deadline?: never };

const membershipTable = (name: string) =>
    Table.make<Membership>({
        name: JSON.stringify(["party-stack:automation:runs", name]),
        keyField: "key",
    });

/** The caller must have removed this listener and hold the catalog transaction. */
export const retireRule = (tables: TablesService, name: string) =>
    Effect.andThen(forgetObservation(tables, name), tables.clear(membershipTable(name)));

/** One owner per runtime partition. A single alarm can dispatch all automations.
 * This observes current state. A row that enters and leaves between snapshots
 * needs an event log if every intermediate transition matters. */
export const installRule = Effect.fn("Automation.install")(function* <Row, E>(
    definition: Omit<Automation<Row, E>, "key" | "run"> & {
        readonly key: (keyof Row & string) | ((row: Row) => string);
        readonly run: (row: Row, occurrence: Occurrence, replay?: Dispatch) => Effect.Effect<unknown, E>;
    },
    // A release calls a keyed action. Never retry one idempotency key with
    // a *different* body. Also avoid copying any protected inputs into state.
    action?: { readonly signature: (row: Row) => string; readonly windowMs: number }
): Effect.fn.Return<
    AutomationHandle,
    BackendError | RuntimeError | OntologyStorageError,
    Runtime | Scope.Scope
> {
    const { name, batchSize = 32, concurrency = 1, query, key } = definition;
    const source = Effect.isEffect(query) ? undefined : query;
    const readQuery: Effect.Effect<AutomationSnapshot<Row>, unknown> = Effect.isEffect(query)
        ? Effect.map(query, (rows) => ({ rows }))
        : query.read;
    const plan = source && keyPlan(source, key);
    if (!name || !Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 1000)
        return yield* invalid("Choose a stable name and a batch size between 1 and 1000.");
    if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > batchSize)
        return yield* invalid("Concurrency must be between 1 and the batch size.");
    const { tables } = yield* Runtime;
    const runs = membershipTable(name);
    const observer = yield* observation(name, source, !definition.includeExisting, plan?.observe);
    const { mark, checkpoint, nextWake, invalidate } = observer;
    const read = (key: string) =>
        tables.get(runs, key).pipe(
            Effect.map((value) => {
                if (!value || value.status === "baseline") return;
                const { deadline: _, signature: _signature, dispatch: _dispatch, ...state } = value;
                return state;
            })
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
        const digest = action?.signature(row);
        const dispatch =
            action && digest
                ? dispatchMarker(current.dispatch, {
                      id: current.id,
                      signature: digest,
                      at: yield* Clock.currentTimeMillis,
                      windowMs: action.windowMs,
                  })
                : undefined;
        if ((current.signature !== undefined && digest !== current.signature) || (action && !dispatch))
            return yield* tables.put(
                runs,
                current.key,
                stored({ ...current, status: current.dispatch ? "uncertain" : "failed", retryAt: undefined })
            );
        const running: Attempt = {
            ...current,
            status: "running",
            ...(digest && { signature: digest, dispatch }),
            attempt: current.attempt + 1,
            retryAt: undefined,
        };
        // An interruption between dispatch and acknowledgement reuses this id.
        yield* tables.put(runs, running.key, stored(running));
        const result = yield* observer
            .duringDispatch(
                Effect.suspend(() =>
                    definition.run(
                        row,
                        {
                            id: running.id,
                            key: running.key,
                            attempt: running.attempt,
                        },
                        current.dispatch && dispatch
                    )
                )
            )
            .pipe(Effect.result);
        let state: Attempt;
        if (result._tag === "Success")
            state = { ...running, status: "completed", signature: undefined, dispatch: undefined };
        else {
            const error = result.failure;
            const retryAt = retryTime(
                yield* Clock.currentTimeMillis,
                running.attempt,
                error instanceof BackendError ? error.retryAfterMs : undefined
            );
            if (action && error instanceof BackendError) {
                const outcome = afterFailure(error, retryAt, dispatch, !!current.dispatch);
                state =
                    outcome.status === "retrying"
                        ? { ...running, ...outcome, retryAt }
                        : { ...running, status: outcome.status, dispatch: undefined };
            } else
                state =
                    definition.retryable?.(error) === false
                        ? { ...running, status: "failed" }
                        : { ...running, status: "retrying", retryAt };
        }
        yield* tables.put(runs, running.key, stored(state));
    });
    const claim = observer.claim(
        plan
            ? (start) =>
                  Effect.map(
                      tables.query(runs, {
                          where: and(gte(deadline, 0), lte(deadline, start)),
                          orderBy,
                          limit: batchSize,
                      }),
                      (rows) => rows.map((item) => item.value.key)
                  )
            : undefined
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
                        const signal = yield* observer.locked;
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
        const desired = yield* membership(snapshot).pipe(
            Effect.mapError((cause) => new RuntimeError({ operation: "automation.baseline", cause }))
        );
        // Persist even an empty baseline. Keep invalidations that arrived during
        // the read. Until both writes commit there is no source due to dispatch.
        yield* tables.withTransaction(
            Effect.gen(function* () {
                const signal = yield* observer.locked;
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
        // Providers may collect concurrent calls with a scoped RequestResolver.
        // Every member records its own attempt and acknowledges independently.
        yield* Effect.forEach(dispatch, (state) => execute(desired.get(state.key)!.row, state), {
            concurrency,
            discard: true,
        });
        return yield* tables.withTransaction(
            Effect.gen(function* () {
                const signal = yield* observer.locked;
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
    yield* observer.attach(runDue, { seed: definition.includeExisting ? undefined : seed });
    return { invalidate, retry, state: read };
});

/** Run a local Effect when a key enters the query. */
export const automate = <Row, E>(definition: Automation<Row, E>) => installRule(definition);
