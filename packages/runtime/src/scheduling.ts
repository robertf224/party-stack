import { afterCommit, beforeCommit } from "@party-stack/ontology-storage/tables";
import {
    Cause,
    Clock,
    Context,
    Effect,
    Exit,
    FiberHandle,
    FiberSet,
    Schedule,
    Scope,
    Semaphore,
} from "effect";
import { makeProcessAlarm, type Alarm, type MakeAlarm } from "./Alarm.js";
import { RuntimeError } from "./RuntimeError.js";
import type { DeadlineSource, SchedulerService } from "./Scheduler.js";
import type { TablesService } from "@party-stack/ontology-storage/tables";

type Start = (work: Effect.Effect<unknown>) => Effect.Effect<void>;
const startDelivery = Context.Reference<Start>("@party-stack/runtime/Scheduler/start", {
    defaultValue: () => Effect.asVoid,
});
type Tasks = FiberSet.FiberSet<unknown, never>;
export const waitUntil = (work: Effect.Effect<unknown>) => Effect.flatMap(startDelivery, (run) => run(work));

interface Entry {
    readonly name: string;
    readonly next: DeadlineSource["next"];
    readonly runDue: (active: Tasks) => DeadlineSource["runDue"];
    retryAt: number;
}

const retryMs = 1000;
const failure = (reason: string) => new RuntimeError({ operation: "scheduler", cause: new Error(reason) });

/** One active host per partition. Only the sources know what survives a restart. */
export const makeScheduler = Effect.fnUntraced(function* (
    tables: TablesService,
    bind: MakeAlarm = makeProcessAlarm
): Effect.fn.Return<SchedulerService, never, Scope.Scope> {
    const scope = yield* Effect.scope;
    const control = yield* Semaphore.make(1);
    const running = yield* Semaphore.make(1);
    const retry = yield* FiberHandle.make<void, RuntimeError>();
    const sources = new Map<string, Entry>();
    let alarm: Alarm | undefined;
    // A successful bind can outlive a failed initial arm so start can retry without rebinding.
    let started = false;
    let closed = false;

    // A failing subsystem must neither starve its peers nor spin on an overdue deadline.
    const backoff = Effect.fnUntraced(function* (entry: Entry, operation: "next" | "runDue") {
        entry.retryAt = (yield* Clock.currentTimeMillis) + retryMs;
        yield* Effect.logWarning("Retrying deadline source", { name: entry.name, operation });
        return entry.retryAt;
    });
    const next = Effect.fnUntraced(function* (entry: Entry) {
        if (entry.retryAt > (yield* Clock.currentTimeMillis)) return entry.retryAt;
        entry.retryAt = 0;
        const result = yield* Effect.exit(entry.next);
        if (Exit.isFailure(result)) {
            if (Cause.hasInterrupts(result.cause)) return yield* Effect.interrupt;
            return yield* backoff(entry, "next");
        }
        const at = result.value;
        if (at !== null && (!Number.isSafeInteger(at) || at < 0)) return yield* backoff(entry, "next");
        return at;
    });

    // Serialize the whole read/arm operation so an older read cannot win a race
    // against the notification for a newer commit.
    const reconcile = Effect.gen(function* () {
        if (!alarm || closed) return;
        let earliest: number | null = null;
        for (const entry of sources.values()) {
            const at = yield* next(entry);
            if (at !== null && (earliest === null || at < earliest)) earliest = at;
        }
        // Adapters handle identical deadlines. A process timer may still have
        // an older change waiting to be applied after its transaction commits.
        yield* alarm.set(earliest);
    });
    // Process timers can only observe committed state. Take a fresh, serialized
    // read snapshot after commit so unrelated writers never upgrade row locks
    // to table locks just to compute the earliest deadline. Native adapters
    // still arm in the same transaction as the state they will recover.
    const processTimer = bind === makeProcessAlarm;
    const arm = Effect.suspend(() =>
        !alarm || closed
            ? Effect.void
            : (processTimer ? tables.withReadTransaction(reconcile) : tables.withTransaction(reconcile)).pipe(
                  Effect.mapError((cause) => new RuntimeError({ operation: "alarm.transaction", cause }))
              )
    );
    const update = control.withPermits(1)(arm);
    // The write has committed. Report failures to the host on start/wake, but
    // retry a missed notification without making the writer replay the commit.
    const notify = update.pipe(
        Effect.catch(() =>
            Effect.gen(function* () {
                yield* Effect.logWarning("Failed to arm alarm after deadline change, retrying");
                yield* FiberHandle.run(
                    retry,
                    Effect.sleep(retryMs).pipe(
                        Effect.andThen(update),
                        Effect.retry({ schedule: Schedule.spaced(retryMs) }),
                        Effect.interruptible
                    ),
                    { onlyIfMissing: true }
                );
            })
        )
    );
    const refresh = Effect.gen(function* () {
        // Inside a writer the storage transaction already owns serialization.
        // Never await control here: an outside refresh may hold it while
        // waiting to enter the same storage transaction.
        if (!processTimer && (yield* beforeCommit(tables, reconcile))) return;
        yield* afterCommit(tables, notify);
    });

    // An immediate alarm may arrive while start is still arming the slot. Wait for
    // startup to finish, then snapshot membership without holding control over callbacks.
    const snapshot = control.withPermits(1)(
        Effect.gen(function* () {
            if (closed) return yield* failure("Closed runtime.");
            if (!started) return yield* failure("Start the scheduler before delivering a wake.");
            return Array.from(sources.values());
        })
    );
    const dispatch = (active: Tasks) =>
        running.withPermits(1)(
            Effect.gen(function* () {
                // Earlier callbacks can move later deadlines, so read each one just before dispatch.
                for (const entry of yield* snapshot) {
                    const at = yield* control.withPermits(1)(
                        Effect.suspend(() =>
                            sources.get(entry.name) === entry ? next(entry) : Effect.succeed(null)
                        )
                    );
                    // A backoff deadline means retry the read, not run the work.
                    if (entry.retryAt || at === null || at > (yield* Clock.currentTimeMillis)) continue;
                    if (closed || sources.get(entry.name) !== entry) continue;
                    const result = yield* Effect.exit(entry.runDue(active));
                    if (Exit.isFailure(result)) {
                        if (Cause.hasInterrupts(result.cause)) return yield* Effect.interrupt;
                        yield* backoff(entry, "runDue");
                    }
                }
                yield* update;
            })
        );

    // A native alarm is a lifetime boundary. Do not return it to the
    // platform while a delivery it started is still consuming a response.
    const wake = Effect.scoped(
        Effect.gen(function* () {
            const active = yield* FiberSet.make<unknown, never>();
            yield* dispatch(active);
            yield* FiberSet.awaitEmpty(active);
        })
    );

    const register: SchedulerService["register"] = (name, source) =>
        Effect.acquireRelease(
            control.withPermits(1)(
                Effect.gen(function* () {
                    if (closed) return yield* failure("Closed runtime.");
                    if (!name || sources.has(name))
                        return yield* failure("Expected a unique nonempty source name.");
                    // The writer arming a timer and the request delivering a wake
                    // can be different principals. A merge retains request-only
                    // grants. Replace services for dispatch. Keep next inside the
                    // writer's transaction during deadline reconciliation.
                    const owner = yield* Effect.context<never>();
                    const sourceTasks = yield* FiberSet.make<unknown, never>();
                    // Use the same clock for eligibility and execution, even if
                    // the host supplies a scoped clock only when delivering a wake.
                    const runDue = (active: Tasks): DeadlineSource["runDue"] =>
                        Effect.updateContext(source.runDue, (delivery) => {
                            const launch: Start = (work) =>
                                Effect.uninterruptible(
                                    Effect.gen(function* () {
                                        // A delivery may close its own source.
                                        // Install both owners before it can execute.
                                        const fiber = yield* FiberSet.run(
                                            sourceTasks,
                                            Effect.interruptible(work),
                                            { startImmediately: false }
                                        );
                                        yield* FiberSet.add(active, fiber);
                                    })
                                );
                            return Context.add(
                                Context.add(owner, Clock.Clock, Context.get(delivery, Clock.Clock)),
                                startDelivery,
                                launch
                            );
                        });
                    sources.set(name, { name, next: source.next, runDue, retryAt: 0 });
                    yield* arm.pipe(
                        Effect.onError(() =>
                            Effect.sync(() => {
                                sources.delete(name);
                            })
                        )
                    );
                })
            ),
            // Scope release may be host eviction. Leave the physical wake intact.
            () =>
                control.withPermits(1)(
                    Effect.sync(() => {
                        sources.delete(name);
                    })
                )
        );
    const start = control.withPermits(1)(
        Effect.gen(function* () {
            if (closed) return yield* failure("Closed runtime.");
            if (!alarm) alarm = yield* bind(wake, tables).pipe(Scope.provide(scope));
            yield* arm;
            started = true;
        }).pipe(Effect.uninterruptible)
    );
    yield* Effect.addFinalizer(() =>
        control.withPermits(1)(
            Effect.sync(() => {
                closed = true;
                sources.clear();
            })
        )
    );
    return { register, refresh, start, wake };
});
