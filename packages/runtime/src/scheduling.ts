import { afterCommit, beforeCommit } from "@party-stack/ontology-storage/tables";
import { Cause, Clock, Effect, Exit, FiberHandle, Schedule, Scope, Semaphore } from "effect";
import { makeProcessAlarm, type Alarm, type MakeAlarm } from "./Alarm.js";
import { RuntimeError } from "./RuntimeError.js";
import type { DeadlineSource, SchedulerService } from "./Scheduler.js";
import type { TablesService } from "@party-stack/ontology-storage/tables";

interface Entry {
    readonly name: string;
    readonly source: DeadlineSource;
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
        const result = yield* Effect.exit(entry.source.next);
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
        // A transactional adapter serializes access to the slot before the
        // source reads. This also covers startup, registration and delivery.
        const current = yield* alarm.get;
        let earliest: number | null = null;
        for (const entry of sources.values()) {
            const at = yield* next(entry);
            if (at !== null && (earliest === null || at < earliest)) earliest = at;
        }
        if (current !== earliest) yield* alarm.set(earliest);
    });
    const arm = Effect.suspend(() =>
        alarm?.transactional
            ? tables
                  .withTransaction(reconcile)
                  .pipe(
                      Effect.mapError((cause) => new RuntimeError({ operation: "alarm.transaction", cause }))
                  )
            : reconcile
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
        if (alarm?.transactional && (yield* beforeCommit(tables, reconcile))) return;
        yield* afterCommit(tables, notify);
    });

    const wake = running.withPermits(1)(
        Effect.gen(function* () {
            if (closed) return yield* failure("Closed runtime.");
            // Snapshot membership only. An earlier callback can move a later
            // deadline. Never hold control while running a writer or its refresh.
            for (const entry of Array.from(sources.values())) {
                const at = yield* control.withPermits(1)(
                    Effect.suspend(() =>
                        sources.get(entry.name) === entry ? next(entry) : Effect.succeed(null)
                    )
                );
                // A backoff deadline means retry the read, not run the work.
                if (entry.retryAt || at === null || at > (yield* Clock.currentTimeMillis)) continue;
                if (closed || sources.get(entry.name) !== entry) continue;
                const result = yield* Effect.exit(entry.source.runDue);
                if (Exit.isFailure(result)) {
                    if (Cause.hasInterrupts(result.cause)) return yield* Effect.interrupt;
                    yield* backoff(entry, "runDue");
                }
            }
            yield* update;
        })
    );

    const register: SchedulerService["register"] = (name, source) =>
        Effect.acquireRelease(
            control.withPermits(1)(
                Effect.gen(function* () {
                    if (closed) return yield* failure("Closed runtime.");
                    if (!name || sources.has(name))
                        return yield* failure("Expected a unique nonempty source name.");
                    sources.set(name, { name, source, retryAt: 0 });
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
            if (!alarm) alarm = yield* bind(wake).pipe(Scope.provide(scope));
            yield* arm;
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
    return { register, refresh, start };
});
