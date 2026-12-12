# Runtime alarms and scheduling

An alarm is a platform capability: one requested wake-up time. The scheduler keeps
many named job deadlines in tables and selects the earliest for that alarm. This
first step supports bounded maintenance passes. It does not persist executable
jobs, payloads, workflow steps, or a distributed queue.

## Public interface

```ts
interface RuntimeService {
    // Existing capabilities include tables, bytes, identity partition and keys.
    readonly alarm?: Alarm;
}

type AlarmGuarantee = "wakes-host" | "best-effort" | "while-running";

interface Alarm {
    readonly guarantee: AlarmGuarantee;
    readonly set: (at: number | null) => Effect<void, RuntimeError>;
    readonly get: Effect<number | null, RuntimeError>;
    readonly onWake: (
        wake: Effect<void, RuntimeError>
    ) => Effect<void, RuntimeError, Scope>;
}

interface ScheduledJob {
    readonly next: (now: number) => number | null;
    readonly run: Effect<void, unknown>;
}

interface SchedulerService {
    readonly guarantee: AlarmGuarantee;
    readonly register: (
        name: string,
        job: ScheduledJob
    ) => Effect<void, RuntimeError, Scope>;
    readonly runDue: Effect<void, RuntimeError>;
    readonly nextDue: Effect<number | null>;
}

// Acquisition and convenience APIs:
Scheduler.make(): Effect<SchedulerService, RuntimeError, Runtime | Scope>;
Scheduler.layer: Layer<Scheduler, RuntimeError, Runtime>;
makeProcessAlarm(): Effect<Alarm, never, Scope>;
every(intervalMs: number, run: Effect<void, unknown>): ScheduledJob;
```

The signatures above abbreviate `Effect.Effect` and `Scope.Scope`. Existing
`Runtime.make` / `RuntimeOptions` accept the optional alarm without changing other
runtime capabilities.

## The host boundary

| Member                 | Purpose                                                                                                                                                                |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Runtime.alarm`        | Optional native platform wake facility. If absent, Scheduler acquires a process timer.                                                                                 |
| `Alarm.set(at)`        | Replace the single pending wake time. `null` cancels it. Time is epoch milliseconds; late and duplicate delivery are permitted.                                        |
| `Alarm.get`            | Read the pending platform slot. It may be null during a wake, even while a job is due.                                                                                 |
| `Alarm.onWake(effect)` | Acquire the exclusive handler until its Scope closes. A second handler fails. The adapter awaits the effect and preserves its errors for host retry.                   |
| `Alarm.guarantee`      | `wakes-host`: can activate an inactive host; `best-effort`: background delivery may be missed; `while-running`: the process must remain alive. None is a deadline SLA. |

A native host adapter forwards its platform wake event to the registered handler.
For example, a Durable Object adapter awaits that effect from `alarm()` and lets
failures reject the event. That adapter is the next PR, not part of this one.

One scheduler owns a Runtime and its alarm. Applications should not set that
alarm directly while the scheduler owns it. Separately constructed Runtime values
must not share the same scheduling table partition without an explicit single
owner; this is not a cross-process lease mechanism.

## Job registration and lifetime

`register(name, job)` is a scoped acquisition. Names are stable identifiers within
the runtime's scheduling tables. Include a backend's namespace in its name when
several backends share one scheduler. Concurrent acquisition of the same name
fails for one caller. A failed acquisition leaves no live registration.

`next(now)` is a pure calculation evaluated at registration and after each run
attempt. Its initial result is used only when no stored deadline exists; otherwise
the stored value wins, including `null`. Deadlines must be non-negative safe
integers or null. After a run, the next deadline must be strictly later than that
run's completion time, or null, preventing immediate rescheduling loops.

`every(60_000, cleanup)` returns a job whose deadline is 60 seconds after the
previous attempt finishes. This is fixed delay, not a wall-clock cron schedule.
An invalid interval fails registration. A long outage causes one catch-up run,
not one run per missed interval. Returning null makes a job dormant, including
across restart; this API has no explicit resume/reset/forget operation yet.

Closing the registration Scope stops future runs and retains the stored deadline.
Already-running work may finish, but its completion cannot alter a replacement
registration, even if the replacement uses the same job object. Closing the
scheduler disarms its alarm and releases ownership. Recreating it and registering
its jobs restores the persisted deadlines. Abrupt process loss leaves recovery
to the platform and next startup.

## Execution and failure

`runDue` serializes wake passes. A pass snapshots the jobs due at its start and
runs each still-registered job once, sequentially. New jobs wait for another pass.
User work does not hold the registration lock. Jobs must be bounded: a job that
never finishes delays later jobs in that pass.

| Outcome                                                               | Behavior                                                                                                              |
| --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Job succeeds                                                          | Persist its next deadline, then rearm for the earliest registered job.                                                |
| Job fails or defects                                                  | Log it, compute/persist its next deadline, and continue other jobs.                                                   |
| Pass is interrupted                                                   | Preserve the interrupted job's deadline and propagate interruption.                                                   |
| Deadline read/write, scheduling calculation, or alarm operation fails | Return `RuntimeError`; the host must retry. Completed jobs whose deadlines were saved are not repeated by that retry. |
| Process-timer wake fails                                              | Retry every second while the handler remains registered. Scope closure stops retries.                                 |

Deadline persistence and the job's work are separate transactions. A crash or a
failed deadline write after work succeeds can repeat that work. Every job must
therefore tolerate repeated attempts. The scheduler does not provide exactly-once
side effects. Native-host retry limits remain the host's limits; durable deadlines
allow catch-up when that host next starts even if native retries are exhausted.

`nextDue` reports the earliest live job deadline for diagnostics, independently of
whether a platform wake is currently pending.

## Review decisions

1. Keep a single slot at the host boundary, with multiplexing in Scheduler.
2. Keep the scheduler a separate Effect service, composed once by the host. Later
   backend constructors should receive that service consistently rather than
   quietly creating independent maintenance timers.
3. Retain deadlines when registration closes, so the same API handles restart.
   Permanent job deletion or explicit rescheduling can be added when a consumer
   needs them; dynamic queue semantics are outside this first release.
4. Let job failures wait for their normal next attempt, but expose infrastructure
   failures to the host. Per-job backoff and execution budgets are future extensions.
