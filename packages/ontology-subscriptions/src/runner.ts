import { BackendError, classifyBackendFailure } from "@party-stack/ontology-backend";
import { mergeWrites, forgetQueryState } from "@party-stack/ontology-backend/query";
import { and, eq, field, gte, lte } from "@party-stack/ontology-storage";
import { Table, type TablesService } from "@party-stack/ontology-storage/tables";
import { Runtime, RuntimeError } from "@party-stack/runtime";
import { Clock, Effect, Scope } from "effect";
import { afterFailure, dispatchMarker, retryTime, type Dispatch } from "./delivery.js";
import { forgetObservation, observation, type Signal } from "./observation.js";
import { subscriptionScope } from "./owned.js";
import type { Subscriber, SubscriptionControl, QuerySnapshot, Occurrence, RunState } from "./types.js";
import type { OntologyStorageError } from "@party-stack/ontology-storage";

const deadline = field("deadline");
const orderBy = [{ field: deadline }];
const invalid = (reason: string) => new RuntimeError({ operation: "subscription", cause: new Error(reason) });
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

// All subscriptions share a bounded set of physical tables. Identity and
// deadlines are indexed separately from the subscriber's private query.
const members = Table.make<Membership & { subscriber: string }>({ name: "party-stack:subscription:members" });
export function stateOf(value?: Membership & { subscriber: string }): RunState | undefined {
    if (!value || value.status === "baseline") return;
    const {
        subscriber: _subscriber,
        deadline: _,
        signature: _signature,
        dispatch: _dispatch,
        ...state
    } = value;
    return state;
}
const bySubscriber = field("subscriber");
const member = (name: string, key: string) => JSON.stringify([name, key]);
const membership = (name: string, value: Membership) => ({
    key: member(name, value.key),
    value: { ...value, subscriber: name },
});
const owned = (name: string) => eq(bySubscriber, name);
export const prepareMembers = (tables: TablesService) =>
    Effect.andThen(
        tables.ensureIndex(members, { name: "subscriber", field: bySubscriber }),
        tables.ensureIndex(members, { name: "deadline", field: deadline })
    );
/** Only a clock subscription maintains exactly one member. Its key is the
 * latest admitted tick, including an unacknowledged delivery. */
export const lastTick = (tables: TablesService, name: string) =>
    Effect.map(
        tables.query(members, { where: owned(name), limit: 1 }),
        ([row]) => row && { tick: Number(row.value.key), retry: row.value.deadline }
    );
export const saveBaseline = (
    tables: TablesService,
    name: string,
    entries: ReadonlyMap<string, { revision: string }>
) =>
    tables.putMany(
        members,
        Array.from(entries, ([key, { revision }]) => membership(name, { key, revision, status: "baseline" }))
    );

/** Remove membership and its recovery wake in the same transaction as the owner. */
export const retireRule = (tables: TablesService, name: string, managed?: Table<Signal>) =>
    Effect.gen(function* () {
        yield* forgetObservation(tables, name, managed);
        yield* forgetQueryState(tables, subscriptionScope(name));
        const rows = yield* tables.query(members, { where: owned(name) });
        const keys = rows.map((row) => row.key);
        if (keys.length && tables.deleteMany) yield* tables.deleteMany(members, keys);
        else for (const key of keys) yield* tables.delete(members, key);
        return rows;
    });

/** One owner per runtime partition. A single alarm can dispatch all subscriptions.
 * This observes current state. A row that enters and leaves between snapshots
 * needs an event log if every intermediate transition matters. */
export const installRule = Effect.fn("Subscription.install")(function* <Row, E>(
    definition: Omit<Subscriber<Row, E>, "key" | "run"> & {
        readonly key: (keyof Row & string) | ((row: Row) => string);
        /** Reconstruct just a missing identity, without saving the old projection. */
        readonly exit?: (key: string) => Row;
        readonly changesOnly?: boolean;
        readonly run: (row: Row, occurrence: Occurrence, replay?: Dispatch) => Effect.Effect<unknown, E>;
    },
    // A release calls a keyed action. Never retry one idempotency key with
    // a *different* body. Also avoid copying any protected inputs into state.
    action?: { readonly signature: (row: Row) => string; readonly windowMs: number },
    managed?: Table<Signal>
): Effect.fn.Return<
    SubscriptionControl & { runDue: Effect.Effect<void, unknown> },
    BackendError | RuntimeError | OntologyStorageError,
    Runtime | Scope.Scope
> {
    const { name, batchSize = 32, concurrency = 1, query, key } = definition;
    const source = Effect.isEffect(query) ? undefined : query;
    const readQuery: Effect.Effect<QuerySnapshot<Row>, unknown> = Effect.isEffect(query)
        ? Effect.map(query, (rows) => ({ rows }))
        : query.read;
    const identify = (row: Row) => (typeof key === "function" ? key(row) : (row[key] as string));
    const { tables } = yield* Runtime;
    const scope = subscriptionScope(name);
    const advance = source?.incremental?.(identify, { tables, scope });
    // If a new release or projection needs a snapshot, the next incremental
    // tick must start from that snapshot or rebuild. Never revive an old index.
    const commitSnapshot = (snapshot: QuerySnapshot<Row>) =>
        snapshot.commit ?? forgetQueryState(tables, scope);
    if (!name || !Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 1000)
        return yield* invalid("Choose a stable name and a batch size between 1 and 1000.");
    if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > batchSize)
        return yield* invalid("Concurrency must be between 1 and the batch size.");
    const scoped = (value: Membership) => membership(name, value);
    const dueFor = (until = Number.MAX_SAFE_INTEGER) =>
        and(owned(name), gte(deadline, 0), lte(deadline, until));
    const observer = yield* observation(name, source, !definition.includeExisting, managed);
    const { mark, checkpoint, nextWake, invalidate } = observer;
    const save = (value: Membership) => {
        const row = scoped(value);
        return tables.put(members, row.key, row.value);
    };
    const read = (key: string) => Effect.map(tables.get(members, member(name, key)), stateOf);
    const retry = (key: string) =>
        tables.withTransaction(
            Effect.gen(function* () {
                if (!(yield* observer.locked)) return false;
                const state = yield* tables.get(members, member(name, key), { forUpdate: true });
                if (state?.status !== "failed" && state?.status !== "retrying") return false;
                yield* save(stored({ ...state, status: "pending", retryAt: undefined }));
                yield* mark([]);
                return true;
            })
        );
    const execute = Effect.fnUntraced(function* (row: Row, current: Attempt, lease: string) {
        // The action can remove its subscription, or another owner can take
        // over and observe an exit. Never recreate obsolete membership.
        const put = (value: Membership) =>
            tables.withTransaction(
                Effect.flatMap(observer.locked, (signal) =>
                    signal?.lease === lease
                        ? Effect.as(
                              definition.exit && value.status === "completed"
                                  ? tables.delete(members, member(name, value.key))
                                  : save(value),
                              true
                          )
                        : Effect.succeed(false)
                )
            );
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
            return yield* put(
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
        if (!(yield* put(stored(running)))) return;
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
        yield* put(stored(state));
    });
    const dueKeys = (start: number) =>
        Effect.map(tables.query(members, { where: dueFor(start), orderBy, limit: batchSize }), (rows) =>
            rows.map((item) => item.value.key)
        );
    const desiredMembership = Effect.fnUntraced(function* ({ rows, next }: QuerySnapshot<Row>) {
        if (next !== undefined && (!Number.isSafeInteger(next) || next < 0))
            return yield* invalid("Expected a nonnegative snapshot deadline.");
        const desired = new Map<string, { row: Row; revision: string }>();
        for (const row of rows) {
            const id = identify(row);
            const revision = definition.revision?.(row) ?? "";
            if (typeof id !== "string" || !id || desired.has(id) || typeof revision !== "string")
                return yield* invalid("Subscriber rows require unique nonempty keys and string revisions.");
            desired.set(id, { row, revision });
        }
        return desired;
    });
    const seed = Effect.fnUntraced(function* (lease?: string) {
        const baseline = yield* Effect.result(advance ? advance(Effect.succeed(null), []) : readQuery);
        if (baseline._tag === "Failure") {
            const cause = baseline.failure;
            // A missing service account must not prevent the rest of the
            // installation from opening. Never treat an inaccessible source
            // as empty. Its first authorized read still sets the baseline.
            if (cause instanceof BackendError && (cause.kind === "Forbidden" || cause.retryable)) {
                return yield* tables.withTransaction(
                    Effect.gen(function* () {
                        const signal = yield* observer.locked;
                        if (signal?.lease !== lease || (signal ? !signal.seeding : managed)) return;
                        yield* checkpoint({
                            ...signal,
                            seeding: true,
                            lease: undefined,
                            at: (yield* Clock.currentTimeMillis) + 60_000,
                        });
                    })
                );
            }
            return yield* new RuntimeError({ operation: "subscription.baseline", cause });
        }
        const snapshot = baseline.success;
        const desired = yield* desiredMembership(snapshot).pipe(
            Effect.mapError((cause) => new RuntimeError({ operation: "subscription.baseline", cause }))
        );
        // Persist even an empty baseline. Keep invalidations that arrived during
        // the read. Until both writes commit there is no source due to dispatch.
        yield* tables.withTransaction(
            Effect.gen(function* () {
                const signal = yield* observer.locked;
                if (signal?.lease !== lease || (signal ? !signal.seeding : managed)) return;
                yield* commitSnapshot(snapshot);
                if (desired.size) yield* saveBaseline(tables, name, desired);
                const pending = signal?.pending;
                yield* checkpoint({
                    at: pending === undefined ? yield* nextWake(snapshot.next) : 0,
                    pending,
                });
            })
        );
    });
    const finish = Effect.fnUntraced(function* (signal: Signal, boundary?: number) {
        if (signal.pending !== undefined) return yield* checkpoint({ at: 0, pending: signal.pending });
        const [head] = yield* tables.query(members, { where: dueFor(), orderBy, limit: 1 });
        yield* checkpoint({ at: yield* nextWake(boundary, head?.value.deadline) });
    });
    const prepare = Effect.fnUntraced(function* (lease: string) {
        const pass = yield* observer.claim(lease, advance ? dueKeys : undefined);
        if (!pass) return;
        if (pass.seeding) return yield* seed(lease);
        // A newer commit can land between claim and reading. In the same
        // snapshot as the rows, include its dirty keys in this tick as well.
        // The next pass can harmlessly reread them. This prevents a join
        // from mixing one side of a commit with the previous other side.
        const writes = observer.current.pipe(
            Effect.map((signal) => mergeWrites(pass.writes, signal?.pending) ?? null),
            Effect.mapError((error) => classifyBackendFailure("storage", error))
        );
        const snapshot = yield* advance ? advance(writes, pass.due) : readQuery;
        const { keys } = snapshot;
        const desired = yield* desiredMembership(snapshot);
        const now = yield* Clock.currentTimeMillis;
        const candidates = yield* tables.transaction((tx) =>
            Effect.gen(function* () {
                const signal = yield* observer.locked;
                if (signal?.lease !== lease) return [];
                yield* commitSnapshot(snapshot);
                const previous = yield* keys
                    ? tx.getMany(
                          members,
                          keys.map((key) => member(name, key))
                      )
                    : tx.query(members, { where: owned(name) });
                const states = new Map(previous.map(({ value }) => [value.key, value]));
                const pending: Progress[] = [];
                const changes: ReturnType<typeof scoped>[] = [];
                const exited: string[] = [];
                for (const key of states.keys()) {
                    if (desired.has(key)) continue;
                    if (definition.exit) desired.set(key, { row: definition.exit(key), revision: "exit" });
                    else exited.push(member(name, key));
                }
                if (exited.length && tx.deleteMany) yield* tx.deleteMany(members, exited);
                else for (const key of exited) yield* tx.delete(members, key);
                for (const [key, { row, revision }] of desired) {
                    const previous = states.get(key);
                    if (previous?.status === "baseline" && previous.revision === revision) continue;
                    // A new member seeds a change trigger. An exit arms on
                    // presence, and disarms again after dispatch or reentry.
                    if ((definition.changesOnly && !previous) || (definition.exit && revision === "")) {
                        changes.push(scoped({ key, revision, status: "baseline" }));
                        continue;
                    }
                    const last = previous?.status === "baseline" ? undefined : previous;
                    const enteredAt = last?.revision === revision ? last.enteredAt : now;
                    const at = definition.at?.(row, enteredAt) ?? enteredAt;
                    if (!Number.isSafeInteger(at) || at < 0)
                        return yield* invalid("Subscriber deadlines must be nonnegative epoch milliseconds.");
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
                    if (current !== last) changes.push(scoped(current));
                    if (current.deadline !== undefined && current.deadline <= now) pending.push(current);
                }
                if (changes.length) yield* tx.putMany(members, changes);
                // With no external work the next deadline belongs in the same
                // transaction as the operator state and membership.
                if (!pending.length) yield* finish(signal, snapshot.next);
                return pending;
            })
        );
        if (candidates.length) return { desired, candidates, next: snapshot.next };
    });
    const passOnce = Effect.fnUntraced(function* (available: number) {
        const lease = crypto.randomUUID();
        const ready = yield* prepare(lease).pipe(Effect.onInterrupt(() => observer.releaseRead(lease)));
        if (!ready) return;
        const { desired, candidates, next } = ready;
        candidates.sort((a, b) => due(a) - due(b));
        const dispatch = candidates.slice(0, available);
        // Providers may collect concurrent calls with a scoped RequestResolver.
        // Every member records its own attempt and acknowledges independently.
        yield* Effect.forEach(dispatch, (state) => execute(desired.get(state.key)!.row, state, lease), {
            concurrency,
            discard: true,
        });
        yield* tables.withTransaction(
            Effect.flatMap(observer.locked, (signal) =>
                signal?.lease === lease ? finish(signal, next) : Effect.void
            )
        );
        return dispatch.length;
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
    if (!managed) {
        yield* prepareMembers(tables);
        yield* observer.attach(runDue, { seed: definition.includeExisting ? undefined : seed() });
    }
    return { invalidate, retry, state: read, runDue };
});

/** Run a local Effect when a key enters the query. */
export const runSubscription = <Row, E>(definition: Subscriber<Row, E>) => installRule(definition);
