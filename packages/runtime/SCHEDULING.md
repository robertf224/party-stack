# Runtime alarms and scheduling

A partition has one scheduler. An alarm asks the host to wake it once. A schedule
records when a named job is due. A handler supplies the code to run in the current
instance. Only the latter is bound to the lifetime of the code that installed it.

## Using the scheduler

```ts
const runtime = yield * Runtime;
const scheduler = runtime.scheduler;

// Install in the lifetime of the backend, outside individual requests.
yield * scheduler.register("notes.gc", every(60_000, collectGarbage));
yield * scheduler.ensure("notes.gc");

// The host calls this after all backends have installed their handlers.
yield * scheduler.start;
```

If the instance closes after 20 seconds, the original deadline remains. A new
instance binds the same name and calls ensure. It gets the remaining 40 seconds,
or one catch-up pass if the deadline has passed. After an attempt, every waits
another 60 seconds from completion. It does not replay every missed interval.

| Operation             | Result                                                                                                                                                               |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `register(name, job)` | Bind one handler in the caller's Scope. A duplicate live name fails. Closing the Scope detaches only this binding.                                                   |
| `ensure(name)`        | Initialize a missing record from the registered handler's `next(now)`. Preserve any existing deadline, including a disabled one.                                     |
| `schedule(name, at)`  | Set or replace a registered job's deadline, including resuming a cancelled job. Use epoch milliseconds.                                                              |
| `cancel(name)`        | Persist a disabled record even if the job was never initialized. Subsequent startup cannot reactivate it through ensure.                                             |
| `forget(name)`        | Delete a detached job's record, e.g. when retiring a backend. A later ensure can recreate it.                                                                        |
| `start`               | Attach the wake handler and reconcile the slot with stored deadlines. Repeat to retry reconciliation. Before this barrier mutations persist but do not arm the slot. |
| `runDue`              | Run one serialized batch after startup. The host may also call this on resume.                                                                                       |
| `nextDue`             | Read the earliest stored deadline, including detached jobs. This can differ from the pending platform slot.                                                          |

Cancellation and detachment do not undo work already in progress. A late
completion cannot overwrite a replacement handler, a reschedule (even to the
same timestamp), or a cancellation. The scheduler checks both identities.

## Public interface

Signatures abbreviate Effect's module-qualified types.

```ts
interface RuntimeOptions {
    // Other platform capabilities omitted.
    scheduling?: Alarm | SchedulerService;
}
interface RuntimeService {
    readonly scheduler: SchedulerService;
}

type AlarmGuarantee = "while-running" | "durable-best-effort" | "durable-at-least-once";
interface Alarm {
    readonly guarantee: AlarmGuarantee;
    readonly set: (at: number | null) => Effect<void, RuntimeError>;
    readonly get: Effect<number | null, RuntimeError>;
    readonly onWake: (wake: Effect<void, RuntimeError>) => Effect<void, RuntimeError, Scope>;
}

interface ScheduledJob {
    readonly next: (now: number) => number | null;
    readonly run: Effect<void, unknown>;
}
interface SchedulerService {
    readonly guarantee: AlarmGuarantee;
    readonly register: (name: string, job: ScheduledJob) => Effect<void, RuntimeError, Scope>;
    readonly ensure: (name: string) => Effect<void, RuntimeError>;
    readonly schedule: (name: string, at: number) => Effect<void, RuntimeError>;
    readonly cancel: (name: string) => Effect<void, RuntimeError>;
    readonly forget: (name: string) => Effect<void, RuntimeError>;
    readonly start: Effect<void, RuntimeError>;
    readonly runDue: Effect<void, RuntimeError>;
    readonly nextDue: Effect<number | null, RuntimeError>;
}

Scheduler.layer: Layer<Scheduler, never, Runtime>;
makeProcessAlarm(): Effect<Alarm, never, Scope>;
every(intervalMs: number, run: Effect<void, unknown>): ScheduledJob;
```

Runtime.make now requires a Scope. Scheduler.layer exposes the exact same
service as runtime.scheduler. The host owns startup and the partition lifetime.
A backend can depend on Scheduler alone. Do not start a scheduler per request.

## Wake delivery

| Guarantee               | What survives host inactivity                                                                                   |
| ----------------------- | --------------------------------------------------------------------------------------------------------------- |
| `while-running`         | Only an in-process timer. It can fire while the process is alive and runnable.                                  |
| `durable-best-effort`   | The platform retains the request but can skip background delivery. Catch up when the host resumes.              |
| `durable-at-least-once` | The platform retains the request and promises a delivery attempt for an outstanding wake. Repeats are possible. |

These describe wake delivery. They say nothing about job success, timeliness,
or the durability of the configured tables. Use the weakest applicable guarantee.

The platform supplies one replaceable slot. Alarm.set(null) explicitly clears it.
Alarm.get can return null during delivery. Alarm.onWake exclusively binds the
callback. Releasing it must preserve a durable request. A cold host installs its
handlers and awaits start before forwarding a pending event. Await the callback
and propagate infrastructure failures to the host. Native retry limits apply.
A process alarm retries a failed callback every second while still attached.
Closing the runtime releases local fibers and callback ownership without writing
a cancellation to the platform.

## Storage and execution boundaries

The built-in scheduler requires one writer per partition. It caches the small
`party-stack:scheduler` table on first use. Rows are keyed by name and hold
`{ due: number | null }`. Names should include a backend namespace. The table
does not contain code, credentials, or workflow payloads. A missing handler
produces a warning. An overdue detached record stays stored and is excluded
from immediate rearming until a handler returns, so it cannot cause a hot loop.

One pass snapshots due handlers, runs up to 32 oldest first, then arms the
earliest remaining deadline. Long work delays other handlers. Keep each pass
bounded and repeat-safe. A workflow service can dispatch due work to a separate
queue with its own authorization, budgets, retries and run history.

Job failures are logged and advance on their normal schedule. Interruption
preserves the unfinished deadline. After an attempt, next must return a time
strictly later than completion or null. Storage, deadline calculation and alarm
errors propagate. Table writes, alarm changes and job effects are separate.
If a write succeeds and arming fails, the deadline remains committed. Retry
startup or the operation to reconcile. A crash before deadline advancement can
repeat an effect. A crash before arming can require another host activation.

For multiple writers, supply a platform-owned SchedulerService via
RuntimeOptions.scheduling. A shared SQL implementation needs durable claims,
expiry and conditional completion, with independent recovery of due partitions.
The local scheduler's locks only coordinate fibers inside one instance.
