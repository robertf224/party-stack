# Deploying a module while it serves requests

Use [`installModule`](README.md#installing-and-retiring-layouts) for a new store, adoption
or a change that can run in one write transaction. For a large existing authority,
let the host open a resumable operation. It is separate from opening the backend
that serves traffic. Capture `revisionGuard(state)` from `readModuleState` once
and keep it with the deployment request. A revision names a definition. A generation
identifies a particular installation, including its code and indexes.

## Running a deployment

```ts
import { prepareOwnedUpgrade, makeOwnedBackend } from "@party-stack/ontology-backend/owned";
import {
    readModuleState,
    revisionGuard,
    readPendingUpgrade,
    readUpgradeProgress,
    retireLayouts,
} from "@party-stack/ontology-storage/module";

Effect.gen(function* () {
    const installed = yield* readModuleState(tables, "notes");
    if (!installed) throw new Error("An online change needs an installed source");

    // Use the same Runtime, blob store and change capture as the serving authority.
    // Persist this request once. Retries use the same source, operation ID and target.
    const request = {
        namespace: "notes",
        operationId: "deploy-2",
        expected: revisionGuard(installed),
        module: notesWithPins,
    };

    // One worker invocation, with the Runtime supplied by the host.
    const deployment = yield* prepareOwnedUpgrade(request);
    const progress = yield* deployment.advance({ limit: 256, desired: "prepared" });

    // The operator can inspect an operation from a separate process.
    const status = yield* readUpgradeProgress(tables, "notes", "deploy-2");

    // When approved, request activation on each subsequent invocation.
    const next = yield* deployment.advance({ desired: "active" });
    if (next.phase === "active") {
        // Reacquire in the serving scope. Guard against a later deployment winning.
        const current = yield* makeOwnedBackend({
            namespace: "notes",
            module: notesWithPins,
            expected: next.to,
        });
        const earlier = yield* current.atRevision("1");
        // Bind the appropriate revision for each caller, applying access policies.
    }
});
```

The host drives progress. Repeat `advance` from a worker, scheduler or deployment tool.
Use a fresh transaction for each call. The host can reopen the operation after a crash,
including a lost reply to its final call. Concurrent workers can share an operation ID.
Only one can commit a given checkpoint. Reusing an ID for different inputs or starting
a competing release while the namespace is reserved fails. Each operation keeps a
durable record of its outcome.

Use `readPendingUpgrade(tables, namespace)` on restart. It returns the nonterminal
reservation, if any, with its operation ID and progress. Keep the reviewed request in
a deployment registry. The checkpoint contains fingerprints and progress, so it cannot
supply a missing deployment artifact. An orphan does not time out. Resolve its
provider outcome before resuming it or requesting cancellation. Retiring old physical
layouts after activation is a separate operation. It leaves operation receipts intact.

The default rename path preserves a field's stored spelling indefinitely. Set
`rewriteRenames: true` on the reviewed request to copy aliased fields into their
current spellings, either immediately or as a later operation on the same revision.
A subsequent identical open is a no-op. SQL uses identity-derived names, with
logical names in PostgreSQL comments. Rewriting a row does not change these IDs.

- `status` is a read. Opening the portable operation reserves its source. `advance`
  commits at most one page of rows or one page of whole commits. `limit` defaults
  to 256 and accepts 1 through 1,000. One large source transaction can change many rows.
- `ready` means the target caught up to an observed head. The source can still change.
  A request for `active` can return `catchingUp`. Check the returned phase.
- To abandon a portable operation, request `cancelled` until it reports `cancelled`.
  Cleanup releases the history reservation and deletes staged rows and attachment
  owners in pages. Leaving a deployment idle can pin log data and block other releases.
- A bad conversion aborts the current page. Repair the data in the live source
  and retry, or cancel and choose another target with a fresh operation ID.
  Recovery after a contract change may need new queries and fresh feed cursors.

## What stays live

1. The deployment records the source position and last primary key of each table
   that needs copying while source writes are fenced. A stable, type-preserving
   property rename can keep the original field encoding. It can activate without
   a row copy. A conversion that changes sort order uses a separate layout.
2. During `copying` the old contract accepts reads and writes. Each page transforms
   the current source rows, retains attachment identities and advances the cursor in
   one transaction. The saved upper bound keeps a growing append-only source finite.
   Reused tables and their indexes stay untouched during preparation.
3. During `catchingUp` the worker uses committed changes to identify affected keys.
   It reads their current values together, deletes absent keys and updates attachment
   roots. A later change is covered by a later commit. The built-in journal retains
   unread commits privately. Normal user feeds still enforce expiration. A native
   log can report a gap. The operation then enters `resetting`, empties its staged
   copy and acquires a new starting position. Transient read errors leave the cursor intact.
4. For activation the worker fences writers, rechecks the source and drains the final
   bounded page if necessary. It validates the next capture binding, switches the
   definition, releases the reservation and records success in one transaction.
   A failed activation keeps the previous binding valid. Installation of indexes on
   shared tables can increase time spent under this fence. Budget enough catch-up
   capacity to outpace arriving commits.
5. Once the application has switched, retire obsolete physical data separately.
   `retireLayouts({ tables, namespace, throughGeneration, blobs })` drops the old
   rows and attachment roots. Compatible old callers use the new data through
   `atRevision`. They do not read a frozen copy of the old table.

## Storage boundary

`planStorageChange` produces the logical transition and the source and target column
layouts without creating a deployment. Use it to inspect publication membership
or plan provider operations. Installed data, provider credentials and row values
are absent from the descriptor.

Host code normally uses `prepareOwnedUpgrade`. A store integrating directly with
`prepareOnlineUpgrade` supplies `capture` for a backfill. It must cover all writers
and all affected keys, including deletes, under the same transaction fences as
the store. Capture positions can have gaps. An entry represents an entire committed
transaction. Capture sees unfiltered keys. Feeding a caller's authorized projection
to a store migration could silently omit data. Writes that bypass the store and its
capture protocol are outside this guarantee.

## Giving a provider the operation

Supply `store.migrations` on `prepareOwnedUpgrade` when the database can own a whole
physical transition. This adapter is independent of `store.capture`. A provider
responsible for copying data also owns change capture during that copy, reconciliation
of deletes, attachment roots, and every other part of physical readiness. Keep the
ordinary capture binding available for the serving backend and its successor.

The provider implements `ManagedChange` from `@party-stack/ontology-storage/module`.

| Member                  | Responsibility                                                                                                                                          |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                    | Identify the provider, destination and version of its plan format across host restarts.                                                                 |
| `plan(step)`            | Inspect a `StorageChange` without making any change. Return `undefined` to let the built-in executor take it. An error fails planning.                  |
| `reconcile(request)`    | Submit or recover the same operation outside the activation transaction. Return the observed phase and a stable `providerId` when available.            |
| `activate(tx, request)` | Verify the actual target and finish local work in the provided transaction. A failure leaves the old module active. Never issue external commands here. |

The host records the plan, source and target identity, operation ID and provider
before calling `reconcile`. Store instructions in the plan's optional `payload`.
Keep credentials in the provider environment. A persistent reservation has one
executor even when a restart changes the host configuration. Reopen it with the
same driver. Recovery never chooses a second executor.

`reconcile` must tolerate duplicate and late calls. Deduplicate on the deployment
namespace and `operationId` even when the initial response went missing. Persist
remote identity before reporting readiness when the provider needs a separate
receipt. Report physical observations accurately. A host may continue driving an
existing command after a crash by calling `advance()`. It persists activation and
cancellation requests before sending them, including the distinction between
approval by the operator and a command already sent to the provider.

| Plan cutover  | Physical work                                                                             | When the logical contract changes                                         |
| ------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `"atomic"`    | Stage to `ready`. Finish inside `activate` with the local deployment record.              | At the explicit activation transaction.                                   |
| `"gated"`     | Stage to `ready`. Wait for `desired: "active"` before switching.                          | After the provider reports `active` and local verification succeeds.      |
| `"automatic"` | The provider may switch during preparation. It can report `active` before local approval. | The host keeps the old definition until explicitly approved and verified. |

For gated and automatic cutover, `keepsSourceLive: true` asserts that the source
keeps serving and its latest writes remain covered right through the local switch,
even after an unobserved remote success. Decline a plan that cannot guarantee this.
The host can stop before a gated activation command is sent. Once sent, resolve
the outcome first. If automatic completion wins a race with cancellation, the
durable observation shows that the provider already switched. The host still
requires approval to expose the new definition. Never treat a cancellation request
as proof of rollback.

The [PostgreSQL implementation](../sql-ontology-storage/README.md#building-postgresql-indexes-online)
exercises atomic activation. The backend conformance tests also cover simulated
gated and automatic operations, lost replies and competing commands.
