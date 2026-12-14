# Runtime alarms and scheduling

A runtime owns one scheduler per partition. The platform supplies wake delivery.
Applications choose what a wake means. A connection can refresh a token without
an ontology. An automation service can interpret a scheduled occurrence as a
request to execute an ontology action.

## The platform

The [alarm interface](./src/Alarm.ts) is one replaceable slot.
`RuntimeOptions.scheduling` accepts a `MakeAlarm` function or a platform-owned
`{ scheduler, schedulerHost }` pair. Omit it to use a scoped Effect timer and the
runtime's tables.

```ts
// The host binds its alarm entry point once at startup.
type MakeAlarm = (wake: Effect<void, RuntimeError>) => Effect<Alarm, RuntimeError, Scope>;

interface Alarm {
    readonly guarantee: WakeGuarantee;
    // Epoch milliseconds. null explicitly cancels the pending wake.
    readonly set: (at: number | null) => Effect<void, RuntimeError>;
    // May be null while the platform is delivering the wake.
    readonly get: Effect<number | null, RuntimeError>;
}
```

A Durable Object adapter would forward its class's `alarm()` event to the bound
callback after the host has started. Await the callback and propagate errors so
the platform can retry. Binding a callback does not set a new deadline. Releasing
the binding must leave durable wakes intact. Native retry limits apply.

| WakeGuarantee   | What the host can expect                                         |
| --------------- | ---------------------------------------------------------------- |
| `while-running` | The runtime must be alive and runnable.                          |
| `best-effort`   | The platform can wake an inactive runtime but may skip delivery. |
| `at-least-once` | The platform promises an attempt. Delivery can repeat.           |

Storage durability is independent. A browser using IndexedDB and an in-page timer
can recover a missed deadline on the next visit even though closing the page
stops the timer.

## Application code

[JobDefinition](./src/JobDefinition.ts) describes a reusable kind of work.
A scheduled job is one pending instance keyed by definition name and ID in a
partition. Version the name for incompatible payload changes. The producer and
host validate payloads using Effect Schema.

```ts
const dispatch = JobDefinition.make({
    name: "automation.dispatch.v1",
    payload: Schema.Struct({ automationId: Schema.NonEmptyString, revision: Schema.Int }),
});
```

The built-in scheduler participates in the active Tables transaction. For
example, the write side of an owned ontology action can update an automation
and its time trigger together when both use the same Tables service.

```ts
yield *
    storage.transaction((tx) =>
        Effect.gen(function* () {
            yield* tx.put(automations, definition);
            if (!definition.enabled) return yield* scheduler.cancel(dispatch, trigger.id);
            yield* scheduler.schedule(dispatch, {
                id: trigger.id,
                payload: { automationId: definition.id, revision: definition.revision },
                at: trigger.nextAt,
            });
        })
    );
```

If an action already owns the transaction, issue the writes directly inside it.
An external scheduler or a separate database requires its own coordination, such
as a transactional outbox.

| Producer                             | Behavior                                                                                                                                         |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `schedule(job, { id, payload, at })` | Create or replace a one-shot. Each replacement gets a fresh occurrence ID, even at the same deadline. Set `ifAbsent: true` for startup defaults. |
| `get(job, id)`                       | Read the pending instance with its decoded payload and deadline, or undefined.                                                                   |
| `cancel(job, id)`                    | Delete the pending instance. Persist user preferences such as disabled triggers on the application object.                                       |

## Host

`Runtime.make` requires a Scope. The [Scheduler and SchedulerHost layers](./src/Scheduler.ts)
expose its existing services. Register trusted handlers for the host's lifetime.
Closing a registration detaches code while keeping the stored deadline.

```ts
const schedulerHost = yield * SchedulerHost;
yield *
    schedulerHost.register(dispatch, (ref, execution) =>
        Effect.gen(function* () {
            // Application helper. Check the current trigger, revision, enabled
            // state and authority, then enqueue a run once per occurrence.
            const nextAt = yield* recordRunIfAuthorized(ref, execution.id, execution.occurrenceId);
            // Optional. Only advance the same still-pending occurrence.
            if (nextAt !== undefined) return { nextAt };
        })
    );

// Singleton maintenance uses the same one-shot mechanism.
yield * Scheduler.periodic({ name: "notes.gc", everyMs: 60_000, run: collectGarbage });

// After all backends have registered. Repeat on resume to reconcile.
yield * schedulerHost.start;
```

`register` accepts one handler per definition name. The handler receives the
payload and `{ id, occurrenceId, scheduledAt, attempt }`. Use a unique key on
the occurrence in the partition's run queue. Attempts start at one and are
recorded before invocation. Interrupted delivery and a lost completion write
preserve the occurrence ID. A retry may observe a committed run.

A void return consumes the one-shot. A returned `nextAt` must be a later epoch
timestamp. The host conditionally applies either result, so an older completion
cannot undo a cancellation, edit or handler replacement. Already-started effects
may still finish. `Scheduler.periodic` preserves existing deadlines, catches up
once and waits a fixed delay after each attempt, including ordinary failures.

The built-in scheduler logs an ordinary handler failure and consumes that
one-shot. Keep critical work in a durable queue with recovery for failed
handoffs. Infrastructure failures during dispatch propagate to the wake source.
The process alarm retries these failures every second while attached.

## Application boundary and limits

For stored automations, keep definitions, credentials, trigger rules, permissions
and execution history in the application. A time trigger can request a runtime
wake. A query trigger can observe changes and persist its progress with run
creation. Both can feed the same authorized run queue. A query subscription
alone cannot wake a stopped process. It needs a durable change source or a
scheduled reconciliation pass. These automation services are future consumers.

The built-in scheduler scans pending rows in `party-stack:scheduler` and assumes
one live host per small partition. Each wake dispatches up to 32 instances
oldest first. Overdue jobs without compatible handlers stay pending without
immediate rearming. Large partitions and distributed claims belong in platform
implementations.

Schedule writes and object changes commit together. An [after-commit
notification](../ontology-storage/TABLES.md#services-layers-and-transactions)
then reconciles the alarm. A failed alarm update retries while the host is
alive. A crash between commit and arming can require another activation.
