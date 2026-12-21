# Reviewing a module release

A module supplies a definition, its supported history, physical index requests and optional
implementation bindings. The author names a **revision** of the definition. Each successful
installation of a changed release assigns a new **generation**, even if only the code or
indexes changed. The caller chooses an **operation ID** for one deployment attempt and keeps
it through restarts. Losing the reply must never turn the same deployment into a new attempt.

## Author a contract

These are the complete authored types in
[`@party-stack/ontology-spec`](../ontology-spec/src/module.ts), shown without readonly modifiers
on individual properties. `defineModule` clones and freezes its input. It does no I/O.

```ts
interface OntologyRevision {
    revision: string; // Stable, nonempty name or content ID
    ontology: OntologyIR; // Full definition, including stable field and parameter IDs
}

type FieldTransforms = Readonly<Record<string, Expression>>;

interface OntologyTransition {
    id: string; // Immutable transition identity
    from: OntologyRevision; // Full earlier definition
    rows?: Readonly<Record<string, FieldTransforms>>; // Target object → new field → expression over old row
    dropObjects?: readonly string[]; // Explicit retirement of source data
    dropProperties?: Readonly<Record<string, readonly string[]>>;
    actions?: Readonly<Record<string, FieldTransforms | false>>; // Source action → new parameter expressions, or block
}

type ModuleIndex = { name: string; objectType: string } & (
    | { kind: "ordered"; properties: readonly string[] }
    | { kind: "membership" | "size"; property: string }
);

type FunctionBinding =
    | { artifact: string; export: string; external?: never }
    | { external: string; artifact?: never; export?: never };

interface OntologyModule extends OntologyRevision {
    transitions?: readonly OntologyTransition[]; // Oldest supported source first
    indexes?: readonly ModuleIndex[]; // Desired access paths, independent of the physical database
    implementation?: {
        id: string; // Immutable identity for the implementation
        functions?: Readonly<Record<string, FunctionBinding>>; // Locator for each declared function
    };
}

declare function defineModule<const M extends OntologyModule>(module: M): M;
```

The next transition's source is the previous transition's target. The last target is the
module itself. The deployment supplies these definitions on every restart. Storage records
the active state and fingerprints of prior definitions, transitions and implementations.
It cannot reconstruct old source code or omitted definitions from the fingerprints.

Here is the [tested Notes example](../ontology-storage/src/testing/notes.ts). Both spellings of
the text property share one stable ID, as do the corresponding edit parameters. V2 adds a
boolean and its create action supplies the same default as the transition.

```ts
import { defineModule, o } from "@party-stack/ontology-spec";
import { planUpgrade } from "@party-stack/ontology-storage/module";
import { notesUpgradeFixture } from "@party-stack/ontology-storage/testing";

const { v1, v2 } = notesUpgradeFixture;
const notes = defineModule({
    ...v2,
    transitions: [
        {
            id: "content-and-pins",
            from: v1,
            rows: { Note: { pinned: o.Expression.literal({ value: false }) } },
        },
    ],
    indexes: [{ name: "pins", objectType: "Note", kind: "ordered", properties: ["pinned", "id"] }],
});

const plan = planUpgrade(notes, v1);
plan.row("Note", { id: "a", body: "draft" });
// { objectType: "Note", value: { id: "a", content: "draft", pinned: false } }
plan.action("edit", { note: "a", body: "updated" });
// { actionType: "edit", parameters: { note: "a", content: "updated" }, explicit: false }
```

### Edit one definition

Use [`patchOntology`](../ontology-spec/src/ir/patch.ts) for authoring. For example,
add a property to Note and leave every unrelated definition intact. The patch
contains just the changed metadata row. A replacement includes all its properties.

```ts
import { patchOntology } from "@party-stack/ontology-spec";

const note = v2.ontology.objectTypes.find((type) => type.name === "Note")!;
const summary = {
    name: "summary",
    displayName: "Summary",
    type: o.optional({ type: o.string({}) }),
};
const draft = patchOntology(v2.ontology, {
    objectTypes: { update: [{ ...note, properties: [...note.properties, summary] }] },
});

const next = defineModule({
    ...notes,
    revision: "3",
    ontology: draft,
    transitions: [...notes.transitions, { id: "add-summary", from: v2 }],
});
planUpgrade(next, v2);
```

The helper checks edits by ID and validates the resulting IR together. It performs
no writes. Review the migration plan and stage the resulting release before activation.
The [activation test](./src/metadataBackend.test.ts) edits an object type and two
actions and adds a third action together.

## Inspect the logical plan

[`planUpgrade(module, installed)`](../ontology-storage/src/module/plan.ts) is synchronous. It
rejects divergent definitions and unsafe structural changes before touching storage. A value
conversion can still fail on a particular row. A request blocked by the plan requires review.
`Values` below means `Record<string, unknown>`.

```ts
interface UpgradePlan {
    module: OntologyModule;
    from: OntologyRevision;
    steps: readonly UpgradeStep[]; // Per-edge object and action plans, added, removed, rewrites
    row(type: string, value: Values): { objectType: string; value: Values } | undefined;
    view(type: string): { objectType: string; read(row: Values): Values } | undefined;
    action(name: string, args: Values): { actionType: string; parameters: Values; explicit: boolean };
    property(type: string, path: readonly string[]): { objectType: string; path: string[] } | undefined;
    selection(type: string, query?: Query): { objectType: string; query: Query } | undefined;
    demand(document: QueryDocument, mode?: "projection" | "entity"): QueryDocument;
}
```

`view` requires a reverse projection. `property`, `selection` and `demand` require equivalent
paths and comparison semantics. For example, converting strings to integers can support
`row` while changing which rows fall in a sorted page. A custom action needs an explicit
compatibility assertion. Replacing a primary key needs a separate identity and reference plan.

## Open the authority

Supply a Runtime and Scope through Effect. The host resolves the locators to callable
functions and starts its scheduler once the sources have been registered. These are the
[constructor options](src/owned.ts) flattened to show the module-specific additions. The
unversioned form replaces module, expected, adopt and rewriteRenames with `ir: OntologyIR`.

```ts
type OwnedModuleOptions = Omit<OwnedBackendOptions, "ir"> & {
    module: OntologyModule;
    expected?: RevisionGuard | null; // null requires an empty store
    adopt?: readonly string[]; // Only for a known legacy store, matched by definition
    rewriteRenames?: boolean; // Copy aliases into current field spellings
};

// Every inherited option is optional.
type OwnerSettings = Pick<
    OwnedBackendOptions,
    | "namespace"
    | "context"
    | "actionScope" // Partition and invocation defaults
    | "mutators"
    | "functions" // Custom action and function implementations
    | "attachments"
    | "prepareUploads"
    | "encrypted"
    | "blobs"
    | "ownerLiveness"
    | "store" // Native engine hooks
    | "delivery"
    | "history"
    | "resultRetentionMs"
    | "rowRetention"
    | "maintenance"
>;

declare function makeOwnedBackend(
    options: OwnedModuleOptions | OwnedBackendOptions
): Effect.Effect<OwnedBackendService, BackendError, Runtime | Scope.Scope>;

interface RevisionBinding {
    ir: OntologyIR;
    backend: OntologyBackendService;
    context?: Record<string, unknown>;
}
```

The result implements `OntologyBackendService`. It also provides `storage.read`,
`storage.transaction`, `blobs`, `resolveActionParameters`, `collectGarbage`, an optional
`installation` (plan, model, state, previous state and changed flag), and
`atRevision(revision, current?)` returning an Effect of `RevisionBinding`.

```ts
Effect.gen(function* () {
    const owner = yield* makeOwnedBackend({ module: notes, namespace: "notes" });
    const older = yield* owner.atRevision("1");
    const result = yield* older.backend.query(oldDocument);
});
```

This reads current data with the old spelling. For policy-bound callers first project the
current backend for that principal, then pass the resulting binding as the second argument.
Old views allow compatible finite and live reads and translated actions. They exclude raw
history, retention, file access, decryption and functions. Keep the same action ID on retry.

[Store options](../../specs/2026-12-04-backend-layering/owned-store.md) are independent.
`supports`, `capabilityKey`, `estimateRows` and `indexes` guide planning. `execute` and
`liveQuery` accept exact document plans. `append` and `expire` customize batch writes.
`capture` binds committed history. `migrations` can own a physical deployment.

## Review the physical plan and controller

`planStorageChange` reads the installed layout without reserving it. The result includes
the source and target, each with its `ModuleState` and array of `ColumnLayout`, plus
the namespace and requested module. A subsequent deployment checks the guard again.

```ts
type OwnedUpgradeOptions = Omit<OwnedModuleOptions, "adopt" | "expected"> & {
    expected: RevisionGuard; // Required because a source must exist
    operationId: string; // Stable across retries
    schedule?: UpgradeRequest & { intervalMs?: number }; // Drive a bounded pass on each due wake
};

interface UpgradeRequest {
    desired?: "prepared" | "active" | "cancelled"; // Prepare until explicitly directed
    limit?: number; // Portable rows or commits, default 256
}
interface UpgradeProgress {
    operationId: string;
    updatedAt: number; // Epoch ms of the last committed checkpoint
    from: RevisionGuard;
    to: RevisionGuard;
    phase:
        | "preparing"
        | "activating"
        | "copying"
        | "catchingUp"
        | "ready"
        | "resetting"
        | "cancelling"
        | "active"
        | "cancelled";
    copiedRows: number;
    replayedCommits: number;
    restarts: number;
    managed?: ManagedProgress; // Provider identity, cutover, intent, observation, remote ID
}
interface OwnedUpgrade {
    status: Effect.Effect<UpgradeProgress, BackendError>;
    advance(request?: UpgradeRequest): Effect.Effect<UpgradeProgress, BackendError>;
}
declare function prepareOwnedUpgrade(
    options: OwnedUpgradeOptions
): Effect.Effect<OwnedUpgrade, BackendError, Runtime | Scope.Scope>;
```

The [driver contract](../ontology-storage/src/module/managed.ts) lets a provider plan a
change, reconcile an external operation and verify or finish activation under the local
writer fence. Omitted intent continues an outstanding managed command.

## Deploy without blocking a full copy

```ts
Effect.gen(function* () {
    const state = yield* readModuleState(tables, "notes");
    if (!state) throw new Error("Install the initial release first");
    const request = {
        namespace: "notes",
        expected: revisionGuard(state), // { revision, generation } from the reviewed installation
        module: notes,
        operationId: "deploy-notes-2",
    };
    const preview = yield* planStorageChange({ ...request, tables });
    const deployment = yield* prepareOwnedUpgrade(request);
    const progress = yield* deployment.advance({ desired: "prepared", limit: 256 });
});
```

Persist the approved request or a reference to it before starting. Repeat `advance` across
worker invocations. Request `desired: "active"` until the returned phase is active, then
reopen with `expected: progress.to` from the completed operation. The host can discover
the in-progress reservation with `readPendingUpgrade(tables, namespace)` and look up an
individual result with `readUpgradeProgress(tables, namespace, operationId)`. Recover the
original module from the deployment registry. Reopening checks the request identity.
A reservation has no implicit timeout. To abandon a reversible operation keep advancing
with `desired: "cancelled"` until cancellation completes. Drain old handles before
`retireLayouts`. See [cutover and recovery](../ontology-storage/MIGRATIONS.md).

### Drive the same upgrade from a runtime

```ts
// Restore the approved request from the host's deployment registry on each cold start.
Effect.gen(function* () {
    const deployment = yield* prepareOwnedUpgrade({
        ...request,
        schedule: { desired: "prepared", intervalMs: 1000, limit: 256 },
    });
    const runtime = yield* Runtime;
    yield* runtime.scheduler.start; // Once, after registering this instance's other sources
    return yield* deployment.status;
});
```

The schedule belongs to this scope. Omitting it keeps manual stepping. The host owns
the approved target phase. To publish, close the preparer's scope, persist approval
and reattach with the same operation ID and `desired: "active"`. An approved host
can also request that target from the outset. A cancelled deployment reattaches
with `desired: "cancelled"` until cleanup finishes. Keep one active owner of the
schedule per namespace. Read the status to decide when to switch traffic.

A Durable Object can drive the whole process in its existing runtime. Forward its
alarm event to `runtime.scheduler.wake`. A different process can also drive the
same controller explicitly with `advance`. See the [cold-start test](../durable-object-runtime/test/runtime.test.ts)
and [failure tests](./src/upgradeSchedule.test.ts).

## Administrative metadata

Ordinary metadata has no schema mutation action. The optional `makeModuleMetadataBackend`
adds a Module row and one action. It accepts a list of staged releases and authorizes
reads and operations, including retries. An authorized caller reads the active row first.

```ts
Effect.gen(function* () {
    yield* admin.applyAction({
        name: "activateModule",
        id: operationId, // Deduplicate a retry within the principal's receipt partition
        parameters: { expectedVersion: active.version, targetRevision: "2" },
    });
});
```

Read `Module { id, revision, version }` first. The active revision is the author’s
name for the schema. Copy the opaque version string into `expectedVersion`. Choose
`targetRevision` from the reviewed releases. Even an index-only change can replace
the installation while keeping the same schema revision. A stale token conflicts.
An identical, authorized retry with the same action ID returns the first receipt.
After a conflict, review the new state and use a new action ID for a new attempt.

This endpoint performs a single-transaction install of a registered schema with the
same implementation. For an authority with native change capture, pass its
`store.capture` binding to the metadata backend. The target layout must remain covered
by that log. A missing or incompatible binding aborts both the install and receipt. Use the host deployment path for large copies or code changes.
Provider-specific metadata editing requires a separate binding with its own supported edits.
