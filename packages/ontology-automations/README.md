# @party-stack/ontology-automations

Run an action when a row enters a query or reaches a deadline. One runtime
owns the schedule. The scheduler shares its alarm with other automations and
storage maintenance. The host calls `yield* runtime.scheduler.start` after
installing the sources, then forwards platform wakes to `runtime.scheduler.wake`.

## Ship a rule in a module

Select action parameters in a typed query. For example, `assign` accepts a
`ticket` object reference. The primary key survives the rename to `ticket`.

```ts
import { module } from "@party-stack/ontology-spec";
import { eq, queryBuilder } from "@party-stack/ontology-spec/query";

const ready = queryBuilder<typeof ontology.Type>()
    .from({ t: "Ticket" })
    .where(({ t }) => eq(t.stage, "READY"))
    .select(({ t }) => ({ ticket: t.id }));

const support = module({
    ontology,
    automations: ({ onEnter }) => ({
        dispatch: onEnter(ready, { action: "assign" }),
    }),
});
```

The builder infers one directly selected primary key or single grouping key.
Otherwise pass `key` beside `action`. Use a unique nonempty string or integer.
The key can be an extra selected field. All other fields supply parameters.
A query with no matches is a valid initial baseline.

An owned host activates the release once per instance. Specify `runAs` at
deployment and supply `resolvePrincipal` on the host or Durable Object endpoint.
This account reads the query and submits the action through ordinary policy
checks. A disabled account delays the initial baseline until an authorized
read succeeds. It retries once a minute while the instance is active. The
host rejects a memory-only placement. Choose a durable runtime with a wake
guarantee for unattended work. A process timer needs an active host.

A remote backend can also be the source and destination for a Party Stack
process. Install the worker under a stable identity in its own runtime.

```ts
import { runAutomations } from "@party-stack/ontology-automations";

const handles =
    yield *
    runAutomations(release.manifest, {
        backend: serviceView.backend,
        identity: "support-service",
        recheckMs: 60_000,
    });
yield * runtime.scheduler.start;
```

Use one observer per installation. The remote backend must support keyed action
retries. A changed payload stops an uncertain retry under the old key. Only a
digest of those parameters is retained. The identity, rule name and compiled
query and destination determine which checkpoint to resume across releases.
Changing the rule starts a new baseline. Changing the package version alone
preserves pending work. For platform-native deployment, check the target plan
instead of starting a second worker.

## Group results and deliver actions

Group a query by team to get one action when each team first qualifies.
Adding another matching ticket to a team that already qualifies leaves that
team in the result. To act once per ticket, keep the ticket as the key.

Set `onEnter(ready, { action: "assign", concurrency: 4 })` for independent
tickets. Each rule starts up to 32 actions per wake and runs one at a time
by default. `concurrency` accepts 1 through 32. Changing it preserves
membership, pending calls and receipt IDs. Results may arrive in any order.

An adapter can combine concurrent calls in an Effect `RequestResolver`
scoped to a single authorized destination. Each call still needs its own
outcome and matching committed receipt. See the [batch test](src/release.test.ts)
for partial throttling. A retry respects both backoff and `retryAfterMs`.

A remote worker can supply `resultRetentionMs` when the destination guarantees
deduplication for that long. Allow for request transit and clock skew. Without
a guarantee, only a definite rejection allows another attempt. Owned workers
use the owner's receipt retention as their limit. Restarting can shorten a
pending call's window. It cannot extend it. An unconfirmed action outside
the window becomes `uncertain`. Reconcile it with the destination before
issuing any new action. Low-level `automate({ run, ... })` callbacks handle
their own side effects and receipts.

## Approve rules at runtime

If users only change a due date or threshold, put that value on an object
and use a fixed query. If they choose the query or action, save the result of
`automationBuilder(ontology).onEnter(ready, { action: "assign" })` as the
`definition` of an ordinary object. A separate approval action can make that
definition visible to the host.

```ts
const approved = queryBuilder<typeof ontology.Type>()
    .from({ r: "Rule" })
    .where(({ r }) => eq(r.approved, true))
    .select(({ r }) => ({ id: r.id, definition: r.definition }));

const support = module({
    ontology,
    automations: ({ fromCatalog }) => ({ custom: fromCatalog(approved) }),
});
```

**Publishing into this query delegates the installation account's authority.**
Protect every way to add or change a selected definition. For example, require
a separate approver and revoke approval when the author edits the rule. Use
a narrowly authorized account. For a personal worker, scope both the catalog
and the backend to that person. A definition cannot choose an account, load
code, or install another catalog. Bound the number of active rules through
your admission policy. The host observes one complete catalog per principal.

Use a unique string `id` and an unpaged query. Select a string `revision` too
if a remove and re-add between observations should start over. New or edited
rules take a baseline and only act on later entries. Observed removal retires
pending retries. It leaves accepted actions and workflows alone. Restarting
resumes unchanged rules. The runner checks for invalidations before dispatch.
A remote change takes effect once observed. Enforce action preconditions in
the destination transaction whenever a race with revocation matters.

A separate catalog can use `runStoredAutomations({ name, ontology, query }, source)`
with `ownedQuery` or `backendQuery`. The trusted handle reports `status(id)`
and `delivery(id, key)` for current rules. An invalid definition is isolated. A failed catalog read or ambiguous catalog identity
suspends delivery until a fresh, complete read. See the
[approval and workflow test](../ontology-host/src/saved.test.ts).

## Resume a workflow

A workflow implements an ordinary action. The [host example](../ontology-host/README.md#workflows)
shows how to author one. Acceptance writes the run and the calling action's
receipt atomically. The program is pinned by digest. Opening an activity view
projects the same run object through a policy.

The host installs one `automate` rule over two queries on the private execution
ontology. One selects deadlines at or before `now()`, including expired leases.
The other selects waits whose observed version of the source predates a write.
The queries share a bounded dispatch budget. A wait with a timeout can match
both, so their union uses the run ID as its key.

The interpreter claims one revision through an action and saves the source
version before reading the wait condition. A write that races the read still
wakes the wait. Only the current claim can advance the checkpoint. The claim
expires after a minute. A new worker reuses the original dispatch ID within
the receiving action's receipt window. An ambiguous write without a safe
retry leaves the run `uncertain`.

Each installation has one runtime owner. A local `waitFor` currently rechecks
on writes anywhere in its source ontology. A remote source needs a recheck
interval. A wait observes current membership, so model a short-lived event
as a persistent object when every occurrence matters.

## Schedule a task at its due time

Assume `ready` is a typed query for active tasks. It selects the string primary
key `id` and an epoch millisecond deadline `dueAt`. The receiving action checks
that the task is still active with that deadline before sending a reminder.

```ts
import { automate, ownedQuery } from "@party-stack/ontology-automations";
import { Effect } from "effect";

const install = Effect.gen(function* () {
    const reminders = yield* automate({
        name: "task-reminders",
        includeExisting: true, // Existing tasks also need reminders.
        query: ownedQuery(backend, ready),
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

- Use a stable, unique name per runtime partition. Install the automation in
  the same scope as its backend. Closing a scope detaches the listener and
  keeps the checkpoint. A new owner rechecks the complete result.
- `ownedQuery` observes the trusted writer. Its invalidation commits in the
  same Tables transaction as the edit. A direct primary key on a simple
  query allows changed-key reads. A function key, window, custom result
  transform or complex dependency requires the complete answer.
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

## Derive deadlines from a query

For a task with a timestamp `dueAt`, use a query such as
`tasks.where(({ task }) => lte(task.dueAt, now()))`. Import the operators from
`@party-stack/ontology-spec/query`. Pass the query to `ownedQuery` or
`backendQuery` and omit `at`. The same plan as a live view finds the next
possible entry or exit and contributes that deadline to the runtime alarm.
An exit also cancels retries. Already overdue tasks join the initial baseline
unless the automation requests `includeExisting`.

## Observe a separate authority

Use `backendQuery(remote, ir, ready, { recheckMs: 60_000 })` as the query
when the automation runs on a separate runtime. Give it a backend bound to
the intended principal. Watches, journal notifications, cheap version checks
or live query changes can wake it early. A periodic local alarm recovers
missed notifications. An authoritative read supplies the action's input.
The platform determines whether this alarm can wake an idle host.

An Effect returning rows can also be used directly. Call
`yield* reminders.invalidate` when its dependencies change. For a custom
source, use `{ read, observe }` to attach a scoped observer. The read returns
`{ rows, next? }` with an optional epoch millisecond deadline for reevaluation. See
[app activation](../../apps/desktop/src/desktop.ts) for combining device
choices and verified downloads, and [credential renewal](../connect/src/core/maintenance.ts)
for scheduling over an owned inventory.
