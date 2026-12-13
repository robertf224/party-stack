# Runtime alarms and scheduling

A job names a kind of work and defines its payload schema. A schedule stores one
instance of that job in a partition. A host binds trusted code to the job name.
An alarm asks the platform to wake the host once.

`Runtime.make` requires a Scope. It creates one scheduler per runtime and exposes
two capabilities. `Scheduler.layer` and `SchedulerHost.layer` project those same
instances. Give application services the producer capability. The host owns the
lifetime of the runtime and the bindings.

## Maintenance

```ts
const sweep = Job.make({ name: "notes.gc", payload: Schema.Null });

const { scheduler, schedulerHost } = yield * Runtime;
yield * schedulerHost.register(sweep, () => collectGarbage);
yield * scheduler.ensure(sweep, { id: "default", payload: null, at: every(60_000) });

// After all backends have installed their handlers.
yield * schedulerHost.start;
```

If the host closes after 20 seconds, the next instance restores the remaining
40 seconds or runs one catch-up pass if overdue. After an attempt the fixed
delay starts again. Missed intervals do not accumulate.

## Stored automations

Share a [typed job definition](./src/Job.ts) between writers and workers.
Use a stable, namespaced name. Version the name for incompatible schema changes.
A single handler can serve many triggers, even several for one automation.

```ts
const dispatch = Job.make({
    name: "automation.dispatch.v1",
    payload: Schema.Struct({ automationId: Schema.NonEmptyString, revision: Schema.Int }),
});
```

A producer can write a schedule before a handler is installed. With the built-in
scheduler, save the definition and change its trigger in one transaction.

```ts
const { scheduler } = yield * Runtime;
const save = scheduler.transaction;
if (!save) return yield * saveWithOutbox(definition, trigger);

yield *
    save((tx, writes) =>
        Effect.gen(function* () {
            yield* tx.put(definitions, definition.id, definition);
            if (!definition.enabled) return yield* writes.cancel(dispatch, trigger.id);
            yield* writes.schedule(dispatch, {
                id: trigger.id,
                payload: { automationId: definition.id, revision: definition.revision },
                at: trigger.nextAt,
            });
        })
    );
```

The worker registers the handler once per host. The example assumes application
helpers for authorization, storage and queueing. Use partition-scoped keys and a
unique constraint or equivalent atomic deduplication in the run queue.

```ts
yield *
    schedulerHost.register(dispatch, (ref, execution) =>
        tables.transaction((tx) =>
            Effect.gen(function* () {
                const current = yield* tx.get(definitions, ref.automationId);
                if (!current?.enabled || current.revision !== ref.revision) return;
                if (!(yield* canRun(tx, current))) return;

                const { id, generation, scheduledAt } = execution;
                const key = JSON.stringify([dispatch.name, id, generation, scheduledAt]);
                yield* enqueueOnce(tx, key, current);
            })
        )
    );
```

Keep definitions, access checks, credentials, quotas, execution history and
workflow retries in the application. Treat a schedule as a request to check
whether work is still allowed. Store small references in the payload. Payloads
are serialized JSON and can remain after completion. Never accept executable
code or arbitrary job names from end users.

Use a one-shot for calendar rules. The application computes the next occurrence
using its time zone and missed-run policy. When advancing a trigger, use
`writes.get` in the same transaction as the queue insertion and replacement.
Check that the schedule is still scheduled with the expected generation and due
time so an old handler cannot undo an edit. For separate stores, use a durable
outbox with reconciliation. An ordinary handler failure finishes a one-shot as
failed, so applications needing reliable handoff must recover failed dispatches.

## Interface

[Scheduler](./src/Scheduler.ts) exposes the producer and host services.
[Job](./src/Job.ts) defines the full public contracts. All operations below
return Effects. Deadlines are nonnegative integer epoch milliseconds.

| Producer operation                    | Behavior                                                                                                                                                                                         |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `schedule(job, { id, payload, at })`  | Create or replace the instance at (job name, ID) in this partition. Each replacement gets a new generation, even at the same deadline.                                                           |
| `ensure(job, options)`                | Create only if missing. Preserve an existing payload, policy, deadline, cancellation or finished one-shot.                                                                                       |
| `cancel(job, id)`                     | Persist a disabled record without its payload. Explicit scheduling resumes it.                                                                                                                   |
| `forget(job, id)`                     | Delete the instance. A later ensure can recreate it. Other instances and handler bindings survive.                                                                                               |
| `get(job, id)`                        | Return undefined, cancelled, scheduled, completed or failed. Non-cancelled records expose decoded payload, generation, attempt, due and everyMs. Finished records have a null deadline.          |
| `transaction((tx, writes) => effect)` | Optional. Atomically change application tables and schedules with the supplied transaction and writer. Keep the body repeatable, use the supplied writer exclusively and avoid external effects. |
| `guarantee`                           | Read the platform's wake delivery guarantee.                                                                                                                                                     |

A number for `at` means one-shot. `every(intervalMs, firstAt?)` persists a
positive fixed delay. The first deadline defaults to one interval from creation.
Both the producer and the handler validate payloads through Effect Schema.

| Host operation           | Behavior                                                                                                                             |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| `register(job, handler)` | Bind one handler per name in the caller's Scope. Closing it detaches code and preserves stored work. Duplicate live bindings fail.   |
| `start`                  | Attach the alarm callback and reconcile the slot. Before startup writes persist without arming. Repeat to retry reconciliation.      |
| `runDue`                 | After startup, dispatch a serialized batch of up to 32 due instances, oldest first, then rearm. A host can also call this on resume. |
| `nextDue`                | Read the earliest stored deadline, including detached jobs. This can differ from the pending platform slot.                          |

Handlers receive the decoded payload and `{ id, generation, scheduledAt, attempt }`.
The scheduler records the one-based attempt before invocation. An interrupted
pass or lost completion write leaves the same occurrence pending. A retry keeps
the generation and scheduled time. Exclude attempt from the deduplication key.
A crash may consume an attempt without running the handler.

An ordinary handler failure is logged. Recurring jobs advance after success or
failure. Cancellation and detachment cannot undo effects already in progress.
A stale completion cannot overwrite a cancellation, replacement or new binding.
Missing or incompatible handlers leave overdue work stored and excluded from
immediate rearming until corrected. Long handlers delay others. Keep work bounded.

## Platform boundary

`RuntimeOptions.scheduling` accepts an [Alarm](./src/Alarm.ts) or a platform-owned
`Scheduling` pair of `{ scheduler, schedulerHost }`. The default combines the
runtime's tables with a scoped Effect timer. The alarm has one replaceable slot.
`set(at)` requests a wake, `set(null)` clears it, and `get` reads the pending
slot, which may be null during delivery. `onWake` exclusively binds a callback.
Releasing that binding preserves durable wakes. On cold start, install handlers
and await startup before forwarding an event. Await the callback and propagate
infrastructure failures. Native retry limits apply. The process alarm retries a
failed wake every second while attached.

| AlarmGuarantee          | Delivery                                                                                      |
| ----------------------- | --------------------------------------------------------------------------------------------- |
| `while-running`         | The timer runs only while the process is alive and runnable.                                  |
| `durable-best-effort`   | The platform retains the request across inactivity but may skip delivery. Catch up on resume. |
| `durable-at-least-once` | The platform retains the request and promises a delivery attempt. Repeats are possible.       |

These describe wake delivery only. Job success, timeliness and table durability
depend on the host and application. Table commits and alarm updates are separate.
An alarm failure after commit leaves the writes in place. Retry startup to
reconcile. A crash before arming may require another host activation.

The built-in scheduler requires **one live owner per storage partition**. It
caches all rows of `party-stack:scheduler` on first use, including terminal
records. Retire old records with forget. A new host can take over after shutdown.
For concurrent producers and workers or large partitions, inject a platform pair.
A SQL implementation needs indexed due times, leases, conditional completion and
independent recovery of due partitions. A platform can also route individual
instances to separate actors behind the same services.
