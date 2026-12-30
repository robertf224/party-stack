# Ontology Storage

Effect-based owned storage derived from `@party-stack/ontology-spec` definitions.
This ports the experimental Effect Tables engine, including its query planner,
secondary indexes, transactions, and driver conformance suite. There is no second
schema language to author: use the ontology IR and its generated Effect codecs.

```sh
ontology-spec generate --ontology ./ontology.ts --outDir ./generated --no-live --effect
```

`generated/effect.ts` exports codecs and model types; `effect-types.ts` supplies
recursive type declarations. Portable `types.ts` and the authored IR remain
independent of Effect and can support future language generators.

```ts
import { OntologyStorage, makeStorageModel, eq, field } from "@party-stack/ontology-storage";
import * as Memory from "@party-stack/ontology-storage/memory";
import { Effect } from "effect";
import { objectSchemas, type Task } from "./generated/effect.js";
import ir from "./ontology.js";

const program = Effect.gen(function* () {
    const model = yield* makeStorageModel({ namespace: "my-app", ir, schemas: objectSchemas });
    const tasks = model.objects.Task;
    const work = Effect.gen(function* () {
        const storage = yield* OntologyStorage;
        yield* storage.ensureIndex(tasks, { name: "project", field: field("projectId") });
        return yield* storage.query(tasks, {
            where: eq(field("projectId"), "project-1"),
            limit: 20,
        });
    });
    return yield* work.pipe(Effect.provide(Memory.layer(model)));
});
```

Use the `sql-ontology-storage` or `indexeddb-ontology-storage` layer for persistence.
When definitions arrive at runtime, omit `schemas` to derive codecs from the IR:

```ts
import { makeStorageModel } from "@party-stack/ontology-storage";
import { Effect } from "effect";
import type { OntologyIR } from "@party-stack/ontology-spec";

// `ir` arrives at runtime, for example from a server's Describe.
export const openModel = Effect.fn("App.openModel")(function* (ir: OntologyIR) {
    return yield* makeStorageModel({ namespace: "my-app", ir });
});
```

Runtime-derived codecs use the same portable/Effect value conversion as generated
codecs. Supply generated schemas when named static object types are available.

A service is the storage capability obtained with `yield* OntologyStorage`; a
layer constructs its implementation and supplies it to your program. SQL requires
an Effect SqlClient layer; IndexedDB requires the platform IndexedDb layer.

`get(object, key)` returns an object or undefined. `put(object, value)` derives
its key from the ontology primary-key property and validates both the object and
key. `query(object, scan)` returns keyed rows; `ensureIndex(object, index)`
validates the scalar field path against the ontology. Object-reference keys are
validated, while reference existence is an execution concern. Attachment handles
round-trip as object values. Optional blob storage integrates their retention metadata into the same transaction; physical byte IO is handled separately.

Indexes and query field paths use the portable ontology representation, including
`outcome.kind` for result values. The service converts Effect Result values at
read/write boundaries, so `_tag` is not a portable query path. Nested Temporal
values preserve their precision. Integer keys remain signed 32-bit numbers.

`contains(field("labels"), "urgent")` tests membership in a scalar-array field;
`inArray(field("status"), ["open", "closed"])` tests a scalar against a literal
list. An array index uses `{ name: "labels", field: field("labels"), multiEntry: true }`.
It stores each distinct element once per row and updates atomically with the row.
Unique array-element indexes are not supported. A size index,
`{ name: "labels:size", field: field("labels"), size: true }`, keys each row by its
list's length (a missing list by the missing value) and answers the list's
missing-value and `length` checks. Owned backends and replicas lazily
ensure query indexes for declared top-level fields, fitted to each property's type: a
scalar index for a scalar (missing-value checks included), an element index for
`contains`, and a size index for a list's missing-value and `length` checks. No scalar
index is requested for a list or struct. Dynamic paths do not create unbounded index
definitions from query input.

## Full queries

Both storage services execute the Query IR from `@party-stack/ontology-spec`.
Use the same helper-built documents for multiple roots, correlated subqueries,
computed fields, conditional selections and pagination:

```ts
import { Type } from "@party-stack/ontology-spec";
import { eq, field, input, selectField, sub } from "@party-stack/ontology-spec/query/ir";
import { OntologyStorage } from "@party-stack/ontology-storage";
import { Effect } from "effect";

const document = {
    inputs: [{ name: "projectId", displayName: "Project", type: Type.string({}) }],
    select: [
        sub("tasks", {
            from: { source: { objectType: "Task" }, binding: "task" },
            where: eq(field("task", "projectId"), input("projectId")),
            page: { limit: 20 },
            select: [selectField("id", field("task", "id"))],
        }),
    ],
};
export const projectTasks = Effect.gen(function* () {
    const storage = yield* OntologyStorage;
    const result = yield* storage.query(document, { inputs: { projectId: "project-1" } });
    // result.tasks contains the selected projections.
    return result;
});
```

OntologyStorage supplies object definitions, relationships and source bindings.
Raw Tables instead takes explicit bindings to record-valued tables:
`tables.query(document, { sources: { Task: taskTable }, inputs })`. It validates
source names, lexical scope, inputs and query structure, while row field types
remain dynamic. `related` and typed `lookup` require ontology metadata and are
rejected on raw Tables; explicit correlated subqueries work at either layer.

A full query uses one read transaction, or reuses the active transaction for
read-your-writes. Projections use portable ontology values, including Result
`{ kind: "ok" | "err", value }`; typed whole-object `get` and
`query(objectStore, scan)` decode through the model's Effect codecs. The latter
and `tables.query(table, scan)` remain typed single-source shorthands returning
keyed rows. Neither service exposes `loadSubset`; backend adapters retain that
capability for replication.

The shared executor lowers supported filters, ordering and windows into each
source's indexed query path and evaluates residual expressions before pagination.
This is finite execution, not query watching/IVM. SQL currently plans the lowered
source queries; a hierarchical document is not compiled into one native SQL join.

Simple unwindowed child equality correlations batch parent keys into `IN` requests
of at most 256 distinct values, then group and evaluate each parent's result.
SQL readers additionally use partitioned `ROW_NUMBER` for per-parent limits and
offsets when the complete filter, grouping key and ordering have native projections.
Other readers, keyset child cursors, parent-dependent residual filters and
property-guarded execution retain the ordinary correlation path. Authorization
wrappers do not advertise grouped reads merely because their underlying storage
supports them: ranking must follow all permission filtering. Policy graphs can
use native windows through their trusted reader; arbitrary public queries are not
fused with policies into one SQL statement. Batching state lives only for the
finite execution; the reference strategy remains available for oracle tests.

Index creation streams existing rows within one transaction. IndexedDB and SQL
use 128-row batches; memory iterates its stored rows in bounded chunks. This
avoids a second table-sized row/entry array. On SQL, module releases can install [physical columns and compound indexes](../sql-ontology-storage/COLUMNS.md).
Ad hoc indexes on generic Tables still prepare portable projections. A failed
build cleans up unpublished entries before a retry. Use `installModule` for
atomic installation where one transaction can cover the entire change.

## Transactions and schema identity

```ts
import { OntologyStorage } from "@party-stack/ontology-storage";
import { Effect } from "effect";
import type { Task, User } from "./generated/effect.js";
import type { StorageModel } from "@party-stack/ontology-storage";

// `model` is the same model the OntologyStorage layer was built from.
export const saveAssignment = Effect.fn("App.saveAssignment")(function* (
    model: StorageModel,
    user: User,
    task: Task
) {
    const storage = yield* OntologyStorage;
    yield* storage.transaction((tx) =>
        Effect.gen(function* () {
            yield* tx.put(model.objects.User, user);
            yield* tx.put(model.objects.Task, task);
        })
    );
});
```

Both callback transactions and `effect.pipe(storage.withTransaction)` share the
native transaction with service calls. Object and raw Tables service calls can
join in either direction. `storage.read` also joins an existing snapshot. Use
`withReadTransaction` for an explicit read boundary. Read transactions reject writes. Failures,
defects, and interruption roll back. Keys, object values, index entries, and the
namespace definition stamp commit together. A failed object mutation makes the transaction rollback-only, even when its failure is caught inside the callback. Catch outside `storage.transaction(...)` to inspect the error after rollback. Complete object mutations are serialized within a transaction, including attachment-root updates. Handles expire at commit/abort;
nested transaction boundaries are rejected. Keep network and blob I/O outside
transaction callbacks.

Storage namespaces are isolated. Opening an existing namespace with different
object definitions or value types fails with `OntologyStorageError` and a
`DefinitionMismatch` reason; no migration or data rewriting occurs implicitly.
Presentation metadata and definition ordering do not change the storage identity.
Migration execution is a future checkpoint. A model copies/freezes its definitions,
and tokens from another model are rejected.

Storage validates the namespace definition on open and reuses a validated
signature while its [Tables change token](./TABLES.md#validating-a-cached-read)
stays the same. Drivers without tracking read the signature each time.
Upgrade all writers before changing a shared definition. Write the migration
through Tables so existing services detect it even across connections.

When supplying generated codecs, the IR and codecs must come from the same generation. Model setup checks
object names and primary keys; it does not prove an arbitrary hand-authored Effect
codec is equivalent to the entire ontology. Existing rows are validated on reads
and new rows on writes. Codec and query failures remain typed storage errors. Attachment-retention
failures preserve a `BlobStorageError` reason (`NotFound`, `Busy`, `Conflict`,
`InvalidValue`, `Bytes`) or pass existing storage failures through unchanged;
they are not serialization failures.

## Planning a module upgrade

A revision names one ontology definition. A module also records supported migrations,
desired indexes and function sources. `buildModule` derives a release. All storage APIs
accept the portable `release.manifest` and never require JavaScript source bytes.

```ts
import { implementation, inputPath, recordExpression } from "@party-stack/ontology-spec";
import { buildModule, compileUpgradePlan, previewMigration } from "@party-stack/ontology-storage/module";
import { notesUpgradeFixture } from "@party-stack/ontology-storage/testing";

const { v1, v2 } = notesUpgradeFixture;
const notes = buildModule(
    implementation(v2.ontology, {
        ...v2,
        migrations: [
            {
                id: "content-and-pins",
                from: v1,
                objects: {
                    Note: recordExpression({
                        id: inputPath("id"),
                        content: inputPath("body"),
                        pinned: { kind: "literal", value: { value: false } },
                    }),
                },
            },
        ],
        indexes: [
            {
                name: "pinned",
                kind: "ordered",
                objectType: "Note",
                expressions: [inputPath("pinned"), inputPath("id")],
            },
        ],
    })
);
const plan = compileUpgradePlan(notes.manifest, v1);
const document = previewMigration(plan.steps[0]!, "Note", { limit: 10 });
const edit = plan.migrateAction("edit", { note: "a", body: "revised" });
```

The example shows the stored expressions. For typed authoring use
[`generateMigration` with a query fragment](../ontology-backend/MODULES.md#author-a-contract).
The preview is a query document for the earlier definition. Installation uses the same
expressions and validates all rows. For example, a checked integer conversion rejects
a fractional value even if the provider's native cast would round it.

`compileUpgradePlan` does no I/O. Each migration targets the next source in the list, ending
at the module's definition. Keep the same property or parameter `id` across a rename.
Without an explicit projection the compiler matches by stable ID, defaulting to the
name. Explicit projections produce a complete replacement record. Dropping a field
requires omitting it from that output. Use `objects: { OldNote: false }` to retire a type.

The plan checks action replay separately. The edit parameter in this example follows
its stable ID from `body` to `content`. The compiler can prove simple assignments with
stable effects. A custom `actions` projection asserts semantic compatibility and must
still validate. Use `actions: { edit: false }` to block old invocations for review.
Rekeying requires a separate strategy for references and collisions.

A compatibility read requires recoverable fields. For example, a rename can preserve
the old comparison order. Converting decimal text to an integer changes the sort order
and prevents translating an old cursor through the conversion.

### Pinning code

An authored function uses `{ javascript: source, export: "run" }` or
`{ external: "contacts.lookup", version: "3" }`. The release pins each JavaScript export by
its file's digest and function signature. Hosts resolve versioned requirements and verify
artifacts before installation. Storage records the implementation with the generation and
rejects different bindings under an existing implementation ID. A code rollback with a
compatible schema preserves intervening writes. See [building a release](../ontology-backend/MODULES.md#build-a-release).

### Installing and retiring layouts

`installModule({ tables, namespace, module, expected, blobs })` checks the current
revision and generation in the transaction that publishes the target. It copies
rewritten types in key order, preserving primary keys and attachment roots.
Unchanged tables are reused. Use `installModuleIn(tx, options)` when an existing
transaction must record the change with other local data. Its caller must propagate
any error to abort that transaction. No provider I/O belongs in an activation callback.

Use `readModuleState(tables, namespace)` to inspect the active release. An
unversioned stamp alone cannot establish a revision. List known source revisions
in `adopt`. Exactly one must match the stored layout. A superseded table keeps its
own blob roots until explicit cleanup with `retireLayouts({ tables, namespace,
throughGeneration, blobs })`. The current generation cannot be retired.

For [online deployment](MIGRATIONS.md), use `prepareOwnedUpgrade` at the authority.
A pure field rename can reuse its encoding. The portable copy path stages changed
tables separately, then replays changed keys before switching the active layout.

## Attachments and retention

`makeOntologyStorage(model, tables, { blobs })` updates object attachment roots
transactionally with object writes and deletes. Construct the blob service with
`makeBlobStorage` from `/blobs`, using the same Tables service and a platform byte
store. Authoritative mode protects referenced identities and bytes; replica mode
permits recoverable byte eviction independently of retained identities. Staging,
byte caching, alias mappings and GC use durable metadata and write/delete intents
so external byte IO does not hold a row transaction open.

For a page of attachments, call `blobs.in(tx).retainMany(changes)` in the
transaction that writes the rows. Supply one entry per owner with its complete
`ids` list. An empty list releases that owner. Use `bytes: false` to retain only
the identity of a downloadable attachment. Other owners can keep its bytes
pinned. A `group` lets the transaction release all matching roots together.

`delete` explicitly deletes the local object. It does not infer a remote deletion
or schedule row eviction. The backend/replica owns journaling, demand, row
retention and GC scheduling; the blob service provides its own collection
operation for that lifecycle to call.

## Key-ordered reads

For rows whose decoded top-level ID always equals the storage key, declare
`Table.make({ name: "Task", keyField: "id" })`. The field must match on every
existing row and every writer must preserve it. Writes check the decoded
value. Changing that invariant for existing data requires a migration.
The planner can use the ascending row key that already breaks ties for
`ORDER BY title, id`. A descending ID or a cursor that supplies a different
ID keeps its original ordering semantics. A unique index alone cannot prove
that its field equals the row key.

A key equality or a small positive `in` inside a conjunction can use a
batched row lookup. The executor rechecks the whole predicate, order,
cursor and limit on the candidates. This avoids eagerly creating a second
unique index per type. Range scans and descending order can still use a
secondary index when needed.

## Engine entry points

`/tables` exposes the ported dynamic engine to drivers and advanced infrastructure;
`/driver`, `/planner`, `/overlay`, and `/testing` keep their existing roles.
`/memory/tables` exposes the raw memory engine. Application storage imports use the
main entry and ontology object tokens. The old engine reference is in [TABLES.md](./TABLES.md).
The main entry does not import memory, IndexedDB, SQL, TanStack, or codegen tooling.

SQL currently retains the shared rows table and JSON projections, with native
SQLite/PostgreSQL planning and indexes. Native
per-property SQL columns remain future work. The former SQLite ontology wrapper
has been replaced by the shared storage backend composition; Durable Object SQL/R2
bridges live in `@party-stack/durable-object-runtime/storage`.
