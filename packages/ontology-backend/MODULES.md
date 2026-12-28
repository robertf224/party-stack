# Build, inspect and deploy a module

The [Tasks example](../ontology/src/examples/module.ts) and its
[end-to-end test](../ontology/src/module.test.ts) use the same projection for a query
preview, a local deployment and an offline replica with a pending edit.

For several modules, start with [the host guide](../ontology-host/README.md).
`buildModule` packages one owned leaf. `build` composes modules and leaf releases
into a verified graph. The host deploys that graph and calls the owned installer
below when a partition is first opened. Supply ontology imports with `provide`
and pinned native functions through `externalFunctions`.

## Author a contract

`schema.ontology` returns ordinary ontology IR with a type-only `Type` field.
`module` takes a snapshot of the definition, its supported migration history,
desired indexes and function sources. A function can be trusted, bundled ESM or a
versioned import that a host must satisfy. See the [authoring types](../ontology-spec/src/module.ts).

```ts
import { schema as s } from "@party-stack/ontology";
import {
    buildModule,
    implementation,
    generateMigration,
    compileUpgradePlan,
    previewMigration,
} from "@party-stack/ontology/module";
import { cast, queryBuilder } from "@party-stack/ontology/query";

const original = s.ontology({
    objectTypes: {
        Task: s.objectType({ properties: { id: s.string(), priority: s.string() }, primaryKey: "id" }),
    },
});
const first = buildModule({ ontology: original });

const revised = s.ontology({
    objectTypes: {
        Task: s.objectType({
            properties: { id: s.string(), priority: s.integer(), pinned: s.boolean() },
            primaryKey: "id",
        }),
    },
    functions: {
        label: s.functionSignature({ parameters: { priority: s.integer() }, returnType: s.string() }),
    },
});
const query = queryBuilder<typeof original.Type>();
const projection = query.fragment("Task", (t) => ({
    id: t.id,
    priority: cast(t.priority, "integer"),
    pinned: false,
}));
const change = generateMigration(first.manifest, revised, { objects: { Task: projection } });
const tasks = implementation({
    ontology: revised,
    migrations: [change],
    indexes: ({ ordered }) => ({ byPriority: ordered("Task", (t) => [t.priority, t.id]) }),
    functions: { label: { javascript: 'export function label({priority}) { return "P" + priority; }' } },
});
const release = buildModule(tasks);
const plan = compileUpgradePlan(release.manifest, first.manifest);
const preview = previewMigration(plan.steps[0]!, "Task", { limit: 10 });
```

Run `yield* oldReplica.query(preview)` against the source. A sample verifies the
projection for those rows. Installation still validates every converted value.
`plan.migrateObject("Task", { id: "a", priority: "002" })` returns a task with numeric priority
`2` and `pinned: false`. This call only projects the object in memory. It returns the destination type and value, or `undefined` for an explicitly retired type. Bad input aborts the step. There is no implicit truncation.

Record projections specify **all** output fields. Omitting a source field in an explicit
projection drops it. Omitting a whole projection asks the compiler to prove preservation
by stable ID, which defaults to the name. Use `objects: { OldTask: false }` for retirement.
Use `actions: { edit: (p) => ({ task: p.task, priority: cast(p.priority, "integer") }) }`
to assert that an earlier edit still has the same meaning. Use `edit: false` to hold
old edits for review. Unproved invocations stay blocked. An object conversion alone
does not establish that an action is safe to replay.

Keep migrations oldest first. Each points to the next source or the current definition.
Generated steps pin the destination's definition digest. The release carries this history
because the storage catalog retains fingerprints rather than enough information to recreate
a missing definition or JavaScript file.

## Bundle typed implementations

For a source build, export a module with statically declared functions. A function can
be inline or imported from its own file. For example, in a trusted `module.ts` file.

```ts
import { implementation } from "@party-stack/ontology/module";
import { revised } from "./schema.js";

const prefix = "P";
export default implementation({
    ontology: revised,
    functions: {
        label: ({ priority }) => prefix + priority,
    },
});
```

Run `ontology build --module module.ts` or use `yield* bundleModule("module.ts")`
from `@party-stack/ontology/module/node`. The build evaluates the local module, extracts
each handler with its static dependencies, and bundles each as a separate ESM artifact.
Keep top-level helpers pure. Use a direct default object or `implementation({...})`, named
imports, constants and function declarations. Spreads in the functions record, mutable
captures and dynamic imports in an inline body are unsupported. Type-check the source
with the project compiler. The bundler transpiles TypeScript and the host calls the
result with validated parameters, accepting a plain result or a Promise.

## Declare indexes

Use the typed callback on a module with a typed ontology. The callback runs once
during authoring. Only the resulting expressions are stored in the release.

```ts
import { length } from "@party-stack/ontology/expression";

const board = implementation({
    ontology: tasksWithTags,
    indexes: ({ ordered, membership }) => ({
        byPriority: ordered("Task", (t) => [t.priority, t.id]),
        byCount: ordered("Task", (t) => [length(t.tags)]),
        byTag: membership("Task", (t) => t.tags),
    }),
});
```

An ordered index projects one tuple per object. A membership index projects each
distinct scalar list element. Ordered keys may be direct scalar properties or the
length of a list property. Membership requires a direct scalar list. The release
builder rejects unsupported expressions. SQL can use all keys of a compound index.
Replicas can use its first key and sort the rest locally.

SQLite stores flat scalar lists in their own encoded JSON columns. Declared
length indexes use the same `json_array_length` expression as filters.
PostgreSQL uses `cardinality` on lossless native arrays. Text arrays retain
a projected length because strings PostgreSQL cannot represent can move the
entire list to the portable remainder. Missing lists count as zero for length
comparisons and remain distinct from empty lists for presence checks.
Existing layouts use their old keys until transactional installation commits.

## Build a release

`buildModule` derives the identities. `encodeRelease` writes a portable bundle, and
`decodeRelease(text, expectedId)` checks the expected identity and verifies the complete
history, bindings and source bytes. A replica needs just `release.manifest`.

| Value                        | When it changes                                                                                        | Who uses it                                                                        |
| ---------------------------- | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| `manifest.revision`          | The definition changes. Authors may preserve an existing identifier.                                   | Old callers and the migration planner select a contract.                           |
| `migration.id`               | The source or target revision changes.                                                                 | Storage rejects changes to a previously installed step, including its expressions. |
| `binding.artifact`           | Bundled source bytes change.                                                                           | One copy of a file can supply several exports.                                     |
| `binding.version`            | The JavaScript binding's signature, export or file changes. External imports supply their own version. | The host resolves the exact implementation.                                        |
| `manifest.implementation.id` | The set of function bindings changes.                                                                  | A code-only release can keep the schema revision.                                  |
| `release.id`                 | The contract, supported history, indexes or code bindings change.                                      | A host verifies the bundle and recognizes an installed release.                    |
| `state.layout.generation`    | The active installation changes, including rollback to older code.                                     | The host fences stale handles and concurrent upgrades.                             |

```ts
import { deploy, revisionGuard } from "@party-stack/ontology/module";
import { loadTrustedJavaScript } from "@party-stack/ontology/module/node";
import { Effect } from "effect";

const upgrade = Effect.gen(function* () {
    // Supply the authority's Runtime and a Scope. A new namespace starts empty.
    const initial = yield* deploy(first, { expected: null });
    const installed = yield* deploy(release, {
        expected: revisionGuard(initial.state),
        loadJavaScript: loadTrustedJavaScript,
    });
    const backend = yield* installed.open;
    return yield* backend.executeFunction("label", { priority: 2 });
});
```

`deploy` resolves all imports and exports before installation. By default it observes the
current installation and checks it again when writing. Supply a guard captured during review
to reject a race with a different deployment. `open` acquires the serving backend in a scope
and checks the resulting generation again. Close the previous serving scope before registering
another owner's maintenance jobs in the same namespace. A code rollback can reuse current
data when the schema is compatible. Changing a schema back needs its own migration.

The Node loader **executes code with the process's privileges**. Supply it only for trusted
code. A digest checks integrity and cannot authenticate the publisher. Bundle dependencies
ahead of time. The loader imports a single ESM file and calls each export with one parameters
object. The host can supply a different loader, or use `{ external: "contacts.lookup", version: "3" }`
and provide `externalFunctions: { "contacts.lookup": { version: "3", run: handler } }`. The handler receives
a read transaction and parameters. Deploying a bundle with unresolved bindings fails.

## Edit one definition

`applyOntologyPatch(ir, edits)` is the pure editing helper. For example, this draft adds
a field to Task without changing other objects or deploying code.

```ts
import { applyOntologyPatch, Type } from "@party-stack/ontology-spec";

const task = revised.objectTypes.find((t) => t.name === "Task")!;
const draft = applyOntologyPatch(revised, {
    objectTypes: {
        update: [
            {
                ...task,
                properties: [
                    ...task.properties,
                    {
                        name: "summary",
                        displayName: "Summary",
                        type: Type.optional(Type.string()),
                    },
                ],
            },
        ],
    },
});
```

For shared edits use the [writable metadata backend](#administrative-metadata).
Build the next release separately after reviewing the migration from the installed contract.

## Inspect the logical plan

[`compileUpgradePlan(module, installed)`](../ontology-storage/src/module/plan.ts) is synchronous. It
rejects divergent definitions and unsafe structural changes before touching storage. A value
conversion can still fail on a particular row. A request blocked by the plan requires review.
`Values` below means `Record<string, unknown>`.

```ts
interface UpgradePlan {
    module: ReleaseManifest;
    from: OntologyRevision;
    steps: readonly UpgradeStep[]; // Per-edge object and action plans, added, removed, rewrites
    migrateObject(type: string, value: Values): { objectType: string; value: Values } | undefined;
    previousView(type: string): { objectType: string; read(row: Values): Values } | undefined;
    migrateAction(name: string, args: Values): { actionType: string; parameters: Values; explicit: boolean };
    translateProperty(
        type: string,
        path: readonly string[]
    ): { objectType: string; path: string[] } | undefined;
    translateObjectType(type: string): string | undefined;
    translateQuery(document: QueryDocument, mode?: "projection" | "entity"): QueryDocument;
}
```

`previousView` requires a reverse projection. `translateProperty` and `translateQuery` require equivalent
paths and comparison semantics. For example, converting strings to integers can support
`migrateObject` while changing which rows fall in a sorted page. A custom action needs an explicit
compatibility assertion. Replacing a primary key needs a separate identity and reference plan.

## Open the authority

Supply a Runtime and Scope through Effect. Call `resolveRelease` to obtain the manifest and
callable functions together. Start the shared scheduler after registering the sources. These are the
[constructor options](src/owned.ts) flattened to show the module-specific additions. The
unversioned form replaces module, expected, adopt and rewriteRenames with `ir: OntologyIR`.

```ts
type OwnedModuleOptions = Omit<OwnedBackendOptions, "ir"> & {
    module: ReleaseManifest;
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

The [Notes example](../ontology-storage/README.md#planning-a-module-upgrade) uses a reversible
rename. The result implements `OntologyBackendService`. It also provides `storage.read`,
`storage.transaction`, `blobs`, `resolveActionParameters`, `collectGarbage`, an optional
`installation` (plan, model, state, previous state and changed flag), and
`atRevision(revision, current?)` returning an Effect of `RevisionBinding`.

```ts
Effect.gen(function* () {
    // This example uses the reversible Notes rename from the storage guide.
    const owner = yield* makeOwnedBackend({ module: notes.manifest, namespace: "notes" });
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
        module: notes.manifest,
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
original bundle from the host's release store. Reopening checks the request identity.
A reservation has no implicit timeout. To abandon a reversible operation keep advancing
with `desired: "cancelled"` until cancellation completes. Drain old handles before
`retireLayouts`. See [cutover and recovery](../ontology-storage/MIGRATIONS.md).

### Drive the same upgrade from a runtime

```ts
// Restore the approved request from the host's release store on each cold start.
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

Ordinary metadata is read-only. `makeEditableMetadataBackend` hosts a **draft** in a
dedicated namespace. It seeds the initial definition once, then reopens stored edits.
Supply `authorize` to check every read, journal request and patch, including retries.
Return the caller's stable authenticated partition on success and fail on denial.
This backend grants access to the complete draft, so keep its endpoint administrative.

```ts
import { makeOntologyReplica } from "@party-stack/ontology";
import {
    editableMetadataOntology,
    loadDefinition,
    makeEditableMetadataBackend,
} from "@party-stack/ontology-backend/meta";

const edit = Effect.gen(function* () {
    const backend = yield* makeEditableMetadataBackend({
        namespace: "task-draft",
        initial: original,
        authorize: authorizeEditor,
    });
    const draft = yield* makeOntologyReplica({ ir: editableMetadataOntology, backend });
    const info = queryBuilder<typeof editableMetadataOntology.Type>()
        .from({ o: "Ontology" })
        .select(({ o }) => ({ version: o.version }));
    const [current] = yield* draft.query(info);
    const receipt = yield* draft.actions.patchOntology(
        { expectedVersion: current!.version, displayName: "Task board" },
        { idempotencyKey: operationId }
    );
    const definition = yield* loadDefinition(backend);
    return { version: receipt.result.version, definition };
});
```

`expectedVersion` is an opaque string from the draft you read. It prevents overwriting
a concurrent edit. `idempotencyKey` identifies a single invocation. Save the request and
retry it unchanged if the reply is lost. A fresh edit uses the new version and a new key.
The metadata rows, version, journal and receipt commit in one transaction. A conflicting
write requires rereading the draft. A later read may already include another editor's changes.

A patch can create, replace and remove definitions together. Omission preserves unrelated
definitions. Pass `null` to clear a top-level optional descriptor. Review the resulting IR
before using it in a new module. A patch never migrates an application's data, installs
JavaScript or deploys a release to an external provider.
