import { Table, afterCommit } from "@party-stack/ontology-storage/tables";
import { Cause, Clock, Effect, Exit, FiberHandle, Schedule, Schema, Scope, Semaphore } from "effect";
import { makeProcessAlarm, type Alarm, type MakeAlarm } from "./Alarm.js";
import { RuntimeError } from "./RuntimeError.js";
import type {
    JobDefinition,
    JobExecution,
    SchedulerHostService,
    SchedulerService,
    Scheduling,
} from "./JobDefinition.js";
import type { TablesService } from "@party-stack/ontology-storage/tables";

const batchSize = 32;
const failure = (operation: string) => (cause: unknown) => new RuntimeError({ operation, cause });
const validTime = (at: number) => Number.isSafeInteger(at) && at >= 0;
const timestamp = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Pending = Schema.Struct({
    name: Schema.NonEmptyString,
    id: Schema.NonEmptyString,
    payload: Schema.String,
    at: timestamp,
    occurrenceId: Schema.NonEmptyString,
    attempt: timestamp,
});
type Pending = typeof Pending.Type;
const pending = Table.make<Pending>({
    name: "party-stack:scheduler",
    codec: { encode: Schema.encodeSync(Pending), decode: Schema.decodeUnknownSync(Pending) },
});
const keyFor = (name: string, id: string): Effect.Effect<string, RuntimeError> =>
    name.length && id.length
        ? Effect.succeed(JSON.stringify([name, id]))
        : Effect.fail(failure("scheduler.key")(new Error("Job name and schedule ID must be nonempty.")));

const decode = <A>(job: JobDefinition<A>, payload: string) =>
    Schema.decodeUnknownEffect(job.payload)(payload).pipe(
        Effect.mapError(() => failure("scheduler.decode")(new Error("Incompatible scheduled payload.")))
    );
interface Handler {
    readonly blocked: Set<string>;
    readonly prepare: (
        payload: string
    ) => Effect.Effect<
        (execution: JobExecution) => Effect.Effect<void | { readonly nextAt: number }, unknown>,
        RuntimeError
    >;
}

/** The table implementation is for small partitions with one active host. */
export const makeScheduler = Effect.fnUntraced(function* (
    tables: TablesService,
    bind: MakeAlarm = makeProcessAlarm
): Effect.fn.Return<Scheduling, never, Scope.Scope> {
    const scope = yield* Effect.scope;
    const control = yield* Semaphore.make(1);
    const running = yield* Semaphore.make(1);
    const retry = yield* FiberHandle.make<void, RuntimeError>();
    const handlers = new Map<string, Handler>();
    let alarm: Alarm | undefined;
    let closed = false;
    const check = Effect.suspend(() =>
        closed ? Effect.fail(failure("scheduler.closed")(new Error("This Runtime is closed."))) : Effect.void
    );

    // Read the committed table directly. A rollback or retried transaction cannot
    // leak a deadline into an in-memory mirror.
    const rows = tables.query(pending).pipe(Effect.mapError(failure("scheduler.read")));
    const arm = Effect.gen(function* () {
        if (!alarm || closed) return;
        const now = yield* Clock.currentTimeMillis;
        let next: number | null = null;
        for (const { value } of yield* rows) {
            const handler = handlers.get(value.name);
            if (value.at <= now && (!handler || handler.blocked.has(value.occurrenceId))) continue;
            if (next === null || value.at < next) next = value.at;
        }
        if ((yield* alarm.get) !== next) yield* alarm.set(next);
    });
    const reconcile = control.withPermits(1)(arm);
    // The mutation is already committed. An alarm outage must not make an
    // application action appear to have rolled back.
    const notify = reconcile.pipe(
        Effect.catch((error) =>
            Effect.gen(function* () {
                yield* Effect.logWarning("Failed to arm committed schedule, retrying", {
                    operation: error.operation,
                });
                yield* FiberHandle.run(
                    retry,
                    Effect.sleep(1000).pipe(
                        Effect.andThen(reconcile),
                        Effect.retry({ schedule: Schedule.spaced(1000) }),
                        Effect.interruptible
                    ),
                    { onlyIfMissing: true }
                );
            })
        )
    );
    const changed = <A>(write: Effect.Effect<A, RuntimeError>) =>
        write.pipe(
            Effect.onExit((result) => (Exit.isSuccess(result) ? afterCommit(tables, notify) : Effect.void))
        );
    const schedule: SchedulerService["schedule"] = (job, options) =>
        Effect.gen(function* () {
            yield* check;
            const { id, at } = options;
            const key = yield* keyFor(job.name, id);
            if (!validTime(at)) return yield* failure("scheduler.schedule")(new Error("Invalid deadline."));
            const payload = yield* Schema.encodeEffect(job.payload)(options.payload).pipe(
                Effect.mapError(() => failure("scheduler.encode")(new Error("Invalid job payload.")))
            );
            const row = { name: job.name, id, payload, at, occurrenceId: crypto.randomUUID(), attempt: 0 };
            if (options.ifAbsent)
                yield* changed(
                    tables.insert(pending, key, row).pipe(Effect.mapError(failure("scheduler.insert")))
                );
            else
                yield* changed(tables.put(pending, key, row).pipe(Effect.mapError(failure("scheduler.put"))));
        });
    const scheduler: SchedulerService = {
        schedule,
        cancel: (job, id) =>
            Effect.gen(function* () {
                yield* check;
                const key = yield* keyFor(job.name, id);
                yield* changed(
                    tables.delete(pending, key).pipe(Effect.mapError(failure("scheduler.cancel")))
                );
            }),
        get: (job, id) =>
            Effect.gen(function* () {
                yield* check;
                const key = yield* keyFor(job.name, id);
                const row = yield* tables.get(pending, key).pipe(Effect.mapError(failure("scheduler.get")));
                if (!row) return undefined;
                return { id, at: row.at, payload: yield* decode(job, row.payload) };
            }),
    };

    const register: SchedulerHostService["register"] = (job, run) =>
        Effect.acquireRelease(
            control.withPermits(1)(
                Effect.gen(function* () {
                    yield* check;
                    if (!job.name || handlers.has(job.name))
                        return yield* failure("scheduler.register")(
                            new Error("Expected a unique nonempty job name.")
                        );
                    const entry: Handler = {
                        blocked: new Set(),
                        prepare: (payload) =>
                            decode(job, payload).pipe(
                                Effect.map(
                                    (value) => (execution) => Effect.suspend(() => run(value, execution))
                                )
                            ),
                    };
                    handlers.set(job.name, entry);
                    yield* arm.pipe(Effect.onError(() => Effect.sync(() => handlers.delete(job.name))));
                    return entry;
                })
            ),
            (entry) =>
                control.withPermits(1)(
                    Effect.sync(() => {
                        if (handlers.get(job.name) === entry) handlers.delete(job.name);
                    })
                )
        ).pipe(Effect.asVoid);

    const dispatch = Effect.fnUntraced(function* (record: Pending, handler: Handler) {
        const { name, id, occurrenceId, at } = record;
        const key = yield* keyFor(name, id);
        const attached = () => !closed && handlers.get(name) === handler;
        if (!attached()) return;
        const prepared = yield* Effect.result(handler.prepare(record.payload));
        if (prepared._tag === "Failure") {
            handler.blocked.add(occurrenceId);
            yield* Effect.logWarning("Incompatible scheduled payload", { name });
            return;
        }
        // Lock only the short claim and completion transactions. Handlers may themselves
        // edit schedules, including their own, while the application remains responsive.
        const claim = yield* control
            .withPermits(1)(
                tables.transaction((tx) =>
                    Effect.gen(function* () {
                        const current = yield* tx.get(pending, key, { forUpdate: true });
                        if (!attached() || current?.occurrenceId !== occurrenceId) return;
                        const attempt = current.attempt + 1;
                        yield* tx.put(pending, key, { ...current, attempt });
                        return { id, occurrenceId, scheduledAt: at, attempt };
                    })
                )
            )
            .pipe(Effect.mapError(failure("scheduler.claim")));
        if (!claim || !attached()) return;
        const result = yield* Effect.exit(prepared.success(claim));
        if (Exit.isFailure(result)) {
            if (Cause.hasInterrupts(result.cause)) return yield* Effect.interrupt;
            yield* Effect.logWarning("Scheduled job failed", { name, occurrenceId });
        }
        const next = Exit.isSuccess(result) && result.value ? result.value.nextAt : undefined;
        const repeat = next !== undefined && validTime(next) && next > at;
        if (next !== undefined && !repeat)
            yield* Effect.logWarning("Ignoring invalid next deadline", { name });
        yield* control
            .withPermits(1)(
                tables.transaction((tx) =>
                    Effect.gen(function* () {
                        const current = yield* tx.get(pending, key, { forUpdate: true });
                        if (!attached() || current?.occurrenceId !== occurrenceId) return;
                        if (repeat)
                            yield* tx.put(pending, key, {
                                ...current,
                                at: next,
                                occurrenceId: crypto.randomUUID(),
                                attempt: 0,
                            });
                        else yield* tx.delete(pending, key);
                    })
                )
            )
            .pipe(Effect.mapError(failure("scheduler.complete")));
    });
    const wake = running.withPermits(1)(
        Effect.gen(function* () {
            yield* check;
            const now = yield* Clock.currentTimeMillis;
            const due = [];
            for (const { value } of yield* rows) {
                if (value.at > now) continue;
                const handler = handlers.get(value.name);
                if (handler && !handler.blocked.has(value.occurrenceId)) due.push({ value, handler });
            }
            due.sort((a, b) => a.value.at - b.value.at);
            for (const { value, handler } of due.slice(0, batchSize)) yield* dispatch(value, handler);
            yield* reconcile;
        })
    );
    const start = control.withPermits(1)(
        Effect.gen(function* () {
            yield* check;
            if (!alarm) alarm = yield* bind(wake).pipe(Scope.provide(scope));
            yield* arm;
        }).pipe(Effect.uninterruptible)
    );
    yield* Effect.addFinalizer(() =>
        control.withPermits(1)(
            Effect.sync(() => {
                closed = true;
                handlers.clear();
            })
        )
    );
    return { scheduler, schedulerHost: { register, start } };
});
