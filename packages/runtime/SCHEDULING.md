# Sharing an alarm

A runtime partition has one scheduler. A subsystem registers a source that can read
its next deadline and process due work. The scheduler arms one platform alarm for
the earliest deadline. There is no scheduler table. Only the source needs to know
how to reconstruct its work on startup.

## Example

The table below belongs to the application. A row's expiry is also its deadline.
Use an index for the ordered lookup on large tables.

```ts
import { field, Table } from "@party-stack/ontology-storage/tables";
import { Runtime } from "@party-stack/runtime";
import { Clock, Effect } from "effect";

const leases = Table.make<{ expiresAt: number }>({ name: "leases" });

const install = Effect.gen(function* () {
    const { scheduler, tables } = yield* Runtime;
    const earliest = tables.query(leases, {
        orderBy: [{ field: field("expiresAt") }],
        limit: 1,
    });
    yield* scheduler.register("leases", {
        next: Effect.map(earliest, (rows) => rows[0]?.value.expiresAt ?? null),
        runDue: tables.withTransaction(
            Effect.gen(function* () {
                const now = yield* Clock.currentTimeMillis;
                const [row] = yield* earliest;
                if (!row) return;
                const current = yield* tables.get(leases, row.key, { forUpdate: true });
                if (current && current.expiresAt <= now) yield* tables.delete(leases, row.key);
            })
        ),
    });

    // The host calls this after installing all its sources.
    yield* scheduler.start;

    return (key: string, expiresAt: number) =>
        tables.withTransaction(
            Effect.gen(function* () {
                yield* tables.put(leases, key, { expiresAt });
                yield* scheduler.refresh;
            })
        );
});
```

## Source contract

- Register one source per subsystem, using a unique name within a partition.
  The name is local to this host. Keep the registration scope alive while serving.
  `Scheduler.layer` exposes the same service as `runtime.scheduler`.
- `next` is a short read of local state. Return epoch milliseconds, zero for
  immediate work or null for no work. Keep this read free of side effects.
  Registration and startup happen outside transactions.
- `runDue` rechecks eligibility and makes one bounded pass. Move, clear or
  advance due work before returning. Leaving work overdue schedules another wake
  immediately. A pass may run more than once. The source owns concurrency checks,
  idempotency and durable retry policy.
- Call `refresh` after edits that can change the deadline, including cancellation.
  Inside a Tables write it reconciles once before commit, using the final
  state. An alarm error aborts the write. Outside a transaction it reconciles
  immediately. Wake delivery recomputes the deadline after dispatch.
- Closing a registration stops future dispatch to that source. Already running
  work may finish. Detaching leaves the alarm alone so shutdown preserves a
  durable wake. A stale wake simply checks the currently registered sources.
  To cancel work, change the source state and refresh before detaching.

## Host and recovery

Supply `Runtime.make({ tables, blobBytes, alarm: bind })` to bind a native
alarm. Omitting `alarm` selects the in-process timer (`while-running`). It cannot
wake a stopped host. On restart the scheduler reads the sources again, so it
can catch up on persisted deadlines. If a supplied alarm fails to bind,
`scheduler.start` fails without switching to the timer.

The host calls `scheduler.start` once the sources are installed. Repeating start recomputes
the earliest deadline without rebinding. A past deadline requests an immediate
wake. Each wake checks each registered source at most once for dispatch and
awaits its work. Multiple deliveries run serially.

Hosts with an external alarm handler await `runtime.scheduler.wake` after
`start` succeeds. For example, a Durable Object forwards its native event with
`await Effect.runPromise(runtime.scheduler.wake)`. Propagate delivery failures
so the platform can retry. A wake before successful startup or after scope
closure fails without dispatching work.

Callback-based adapters such as the process timer receive the same wake Effect
during binding. Each platform delivers a wake through one of these paths.
Releasing the binding preserves a pending durable wake. One partition needs
one active alarm owner.

The platform reports wake delivery as `while-running`, `best-effort` or
`at-least-once`. This is independent of the persistence of source data.
A failed read, invalid deadline or failed pass backs off that source for a
second while peers continue. Alarm failures propagate on start and delivery.
A failed refresh outside a write retries while the host is alive.

## Adapter contract

The runtime calls `bind(wake, tables)` once. Start the scheduler before serving
writes. All adapters receive `set(at)` in a Tables write, including startup and
wake reconciliation. A rollback must preserve the previous alarm. The same
deadline can be requested repeatedly. The adapter owns deduplication and any
physical wake mechanism. `get` reports the slot visible to the adapter.

- A native adapter can enlist the platform alarm directly in its transaction.
  A database-backed adapter could store a deadline that an independent worker
  scans. Ensure concurrent read/compute/write attempts serialize or retry.
- The process adapter uses `afterCommit` to install the timer. It discards
  notifications from rolled-back attempts and ignores late notifications
  superseded by a newer commit. A process timer cannot restart a stopped host.
  The next startup reconstructs deadlines from the sources.

Deadline reads must use ambient operations such as `tables.get` and
`tables.query`. Opening another transaction or doing network IO in `next` is
unsupported. A host promising autonomous recovery needs a durable handoff.
A callback after commit alone cannot provide that guarantee.
