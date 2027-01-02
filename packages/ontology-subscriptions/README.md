# @party-stack/ontology-subscriptions

An action can save a subscription on an object. When a row enters a query or
a schedule reaches its next tick, the host invokes another action as the user
who saved it. Replace the handle to replace the subscription. Remove it or
delete the owner to retire the subscription in the same transaction.

## Define the owner

Use any object type with a subscription property. This example adds a timer
to a maintenance job. Its action takes a portable definition. Validate who
can register a job in the ontology policy and constrain the allowed
definitions if the user can choose one.

```ts
import { implementOntology, onSchedule, schema as s } from "@party-stack/ontology-spec";
import { deleteObject, subscribe } from "@party-stack/ontology-spec/program";

const tasks = s.ontology({
    id: "tasks",
    objectTypes: {
        Job: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), timer: s.subscription() },
        }),
    },
    actionTypes: (scope) => ({
        register: s.actionType({
            parameters: { id: s.string(), definition: s.subscriptionDefinition() },
            program: ({ id, definition }) => [
                scope.createObject("Job", { id, timer: subscribe(definition) }),
            ],
        }),
        remove: s.actionType({
            parameters: { job: scope.objectReference("Job") },
            program: ({ job }) => [deleteObject(job)],
        }),
        // Supply this action's implementation in the application.
        sweep: s.actionType({ parameters: {} }),
    }),
});

const timer = onSchedule({ every: { minutes: 10 } }, { actionType: "sweep" });
const app = implementOntology(tasks, {
    objects: { Job: [{ id: "cleanup", timer }] },
});
```

At installation the host infers the single matching create action and invokes
it as the verified installer. Changes require an unambiguous authorized update
or delete. A second install with identical inputs preserves the same handle.
The host refuses to take over existing application data. See
[deployment tests](../ontology-host/src/objects.test.ts).

A user can also call `register({ id, definition: timer })`. The stored value is
an opaque `{ subscriptionId }`. Reading the value cannot start, move or cancel
a subscription. For approval flows, let the author save a proposed definition
and the approver issue the handle in a separate action. See
[the approval example](../ontology-host/src/saved.test.ts).

Fixed intervals align to the Unix epoch. Ten minutes means 12:00, 12:10,
12:20 UTC. Installation takes a baseline. After downtime, the latest missed
tick is eligible. A pending dispatch keeps its original receipt identity.

## Deliver once

Use `once` to deliver a single action with fixed arguments. A query waits
for **any** matching row, including one already present at the first read.
There is no per-row key. The action gets just the declared parameters.

```ts
import { once } from "@party-stack/ontology-spec";
import { Temporal } from "temporal-polyfill";

const scheduled = once({ at: Temporal.Instant.from("2030-01-01T12:00:00Z") }, { actionType: "sweep" });
const approved = once(
    { when: openTickets, timeoutMs: 60_000 },
    { actionType: "assign", parameters: { ticket: "42" } }
);
```

Store either declaration with `subscribe` just like a recurring rule.
An elapsed instant runs on the next wake. A timeout starts at registration
and ends the wait without invoking the action. Replacing the owning property
or deleting the owner retires the previous receipt and its wake together.
The destination still checks the creator's current access when it writes.

Supply `onResult` when a local action should receive the result. The result
is saved before the receiver runs. A retry of the receiver uses the saved
value, even after a restart. The receiver's local edits and retirement or
replacement of its subscription share a transaction.

```ts
const reserve = once(
    { at: Temporal.Instant.from("2030-01-01T12:00:00Z") },
    {
        actionType: "reserve",
        parameters: { ticket: "42" },
        onResult: { actionType: "save", parameters: { id: "42" } },
    }
);
```

The subscription supplies `save` with `{ id: "42", result }`. The primary
action's return type must match the `result` parameter. The receiver is
authorized again as the creator at delivery time.

## React to query membership

For a ticket application with an `assign({ ticket })` action, use the following
definition in place of the timer.

```ts
import { onEnter } from "@party-stack/ontology-spec";
import { eq, queryBuilder } from "@party-stack/ontology-spec/query";

const ready = queryBuilder<typeof support.Type>()
    .from({ t: "Ticket" })
    .where(({ t }) => eq(t.stage, "READY"))
    .select(({ t }) => ({ ticket: t.id }));

const dispatch = onEnter(ready, { actionType: "assign", concurrency: 4 });
```

Each selected row supplies the action parameters. The compiler can infer a
single selected primary key or grouping key. Otherwise supply `key` next to
`actionType` and select that field. Use a unique nonempty string or integer.
An extra identity field is omitted from the action arguments.

The initial authorized result establishes membership, even when empty.
Set `includeExisting: true` on `onEnter` to treat the first authorized read as
entries. Use `onChange(query, { actionType })` to dispatch the new projection
when selected fields change for a continuously present key. Use
`onExit(query, { actionType })` with a key-only selection to deliver the last
visible identity when the key disappears. Losing access can cause an exit.
The destination action must authorize its inputs against current state.
An exit never stores a copy of previously visible fields.

By default, an `onEnter` trigger ignores existing matches.
An existing key must exit and reenter to fire again. For a threshold per
team, use the team as the grouping key and filter the groups. For every
occurrence of a short-lived event, store an event object with a unique ID.
A snapshot source can miss transitions between observations.

An owned write records affected keys or invalidates the result in the same
transaction. This includes changes to grants reached through policy queries.
Live queries, replicas and subscriptions share the incremental operators.
For supported selections, ordered windows, groups and correlations, the
owner stores operator state in Tables with the consumer checkpoint. After
eviction it can read just the affected keys. A clock comparison such as
`lte(t.dueAt, now())` supplies a deadline. At that time an indexed lookup
finds the rows that crossed the boundary. A lost position or unsupported
shape requires a fresh authorized result and comparison with saved membership.

## Identity, failure and wakeups

Only the creator ID survives the request as execution identity. The host
evaluates current policy for the initial snapshot, subsequent reads and
actions. An object-reference user must still exist. For scalar IDs, check
membership in the policy. Optional session fields are absent during durable
execution. See [the host](../ontology-host/README.md#scheduled-actions) for
installer identity and authorization on wake.

The runtime schedules the earliest pending deadline across subscriptions,
workflow waits and storage maintenance. Start the scheduler after its sources
are installed. A process timer requires an active host. Unattended work
requires persistent storage and a platform that can wake the owner.

A clean shutdown during a query releases the read so the next host can resume
immediately. A crash or an interruption during delivery leaves a recovery
deadline of up to one minute. The platform may wake later. Once another worker
claims the subscription, the old worker can no longer change membership or
acknowledge a delivery.

Each subscription can start up to 32 actions per batch. Concurrency defaults
to one and accepts values from 1 to 32. Each occurrence has an independent
receipt and retry time. After a lost reply, retries use the same ID within
the destination's receipt window. A call with an unconfirmed outcome beyond
that window becomes `uncertain`. Inspect the receiving system before issuing
new work. Removing the owner prevents a pending owned action from committing.
It cannot undo an effect that already left the transaction.

A [workflow action](../ontology-host/README.md#workflows) can wait for a
query, sleep, call a function or apply more actions. Its durable run belongs
to the submitting user. The read-only `workflowOntology` exposes that user's
own progress.

The [workflows package](../workflows/README.md) uses the same `programAction` builder as the
[approval example](../ontology-host/src/programs.test.ts). Each program
selects an acceptance action, an optional progress action and a read projection.
A private action edits only its own state. Admission, the receipt and the first
wake commit together. Replacing the public action stops new submissions without
losing its pending deliveries.

A module can keep a private `next` subscription on its own object. The
subscription holds a single request, its arguments and any dispatch marker.
A receipt expression chooses the next private action, if any. Only the
authorized owner transaction can subscribe to it. Knowing the action name
alone gives no access. The writer schedules
the wake when the action stores its new handle. Clearing `next`, deleting the object,
or finishing the run retires its saved state in the same transaction. A
replacement run with the same key gets a new handle and cannot inherit an
old claim. Headless deliveries keep a compact result for repeat requests.

Timers and query dependencies share an indexed queue for all runs in the
installation. A matching write records the changed keys on the subscription. A write during a claim stays pending
until the reader checkpoints or its lease expires. A restart fences outstanding
reads immediately. A delivery that might have left the process retains its lease.

An owned `waitFor` can join an existing wait on the same query, inputs,
contract and user in its installation. An owned projection can also prove
the same read independent of the caller, using the same read grants as
[shared live queries](../ontology-backend/README.md#sharing-a-live-result).
Only then can different users share a wait. Up to 128 runs share a physical
observation, including its clock and incremental state. A match commits a
timestamp for each participant so a slow or restarted scheduler can finish
delivery without missing the event. Each run retains its own arguments and
timeout. If the observing run fails or times out, the others re-establish
the observation. Subsequent action permissions are checked at execution.
[Measure the work on SQLite](../ontology/bench/workflowWaits.ts) for shared
conditions and for distinct keys.

## In-process maintenance

Use `subscribeToQuery` for trusted code with a scoped owner and an idempotent
handler. [App activation](../../apps/desktop/src/desktop.ts) uses a custom
selection over multiple query roots. [Credential renewal](../connect/src/core/maintenance.ts)
uses a managed subscription and a workflow action.

### Schedule a task at its due time

Assume `ready` is a typed query for active tasks. It selects the string primary
key `id` and an epoch millisecond deadline `dueAt`. The receiving action checks
that the task is still active with that deadline before sending a reminder.

```ts
import { subscribeToQuery } from "@party-stack/ontology-subscriptions";
import { Effect } from "effect";

const install = Effect.gen(function* () {
    const reminders = yield* subscribeToQuery(backend, {
        name: "task-reminders",
        includeExisting: true, // Existing tasks also need reminders.
        query: ready,
        key: "id",
        revision: (task) => String(task.dueAt),
        at: (task) => task.dueAt,
        run: (task, occurrence) =>
            backend.applyAction({
                name: "remind",
                id: occurrence.id,
                parameters: { task: task.id, expectedDeadline: task.dueAt },
            }),
        retryable: (error) => error.retryable,
    });
    return reminders;
});
```

By default, the first successful installation records matching keys and
revisions without running any actions for them. An installation fails if it
cannot read that baseline. Changes that arrive during the read are queued.
Reopening the same name compares the new result with persisted membership,
including when the baseline was empty. It also resumes outstanding attempts.
Use `includeExisting: true` for maintenance that must cover preexisting rows.

Omit `at` for immediate delivery. Omit `revision` to run once per observed
entry. Change the revision whenever the operation or its arguments change.
For a duration since entry, use the second argument to `at`, for example
`(_, enteredAt) => enteredAt + 60_000`. Exiting the result cancels pending
delivery. Reading the same key again after an observed exit starts a new
occurrence. A row can enter and leave between reads. Use persistent event
objects as the input when every transition matters.

- Use a stable, unique name per runtime partition. Install the subscription in
  the same scope as its backend. Closing a scope detaches the listener and
  keeps the checkpoint. A new owner rechecks the complete result.
- The observer runs on the trusted writer. Its invalidation commits in the
  same Tables transaction as the edit. A direct primary key on a simple
  query allows changed-key reads. A custom result transform needs the complete answer. The query planner
  chooses incremental maintenance when it can preserve the result.
- Delivery happens outside that transaction. A crash after dispatch can
  repeat the call with the same occurrence ID. Verify the destination's
  idempotency support and retention window. For irreversible work without
  receipts, fence uncertain attempts in the credential or resource owner.
- Tables keep keys, revisions, deadlines and attempt state. Keep secrets
  out of keys and revisions. Each retry reads the current input again.
  Configure `batchSize` to bound starts per wake. The default is 32.
- Inspect `yield* reminders.state(taskId)`. A transient failure retries
  with exponential backoff capped at five minutes. A terminal rejection
  waits for a new occurrence or `yield* reminders.retry(taskId)`, which
  preserves its ID.

### Derive deadlines from a query

For a task with a timestamp `dueAt`, use a query such as
`tasks.where(({ task }) => lte(task.dueAt, now()))`. Import the operators from
`@party-stack/ontology-spec/query`. Pass the query to `subscribeToQuery` and omit `at`. The same plan as a live view finds the next
possible entry or exit and contributes that deadline to the runtime alarm.
An exit also cancels retries. Already overdue tasks join the initial baseline
unless the maintenance callback requests `includeExisting`.
