# IndexedDB Tables

Browser implementation of `@party-stack/ontology-storage`, using Effect's browser
IndexedDb service for injectable platform primitives. Each partition holds rows and
definitions. Version 1 stores index entries separately. Version 2 indexes the row's
own projection keys. Once the layout is installed, applications can change logical
tables and indexes without another browser version change.

```ts
import * as IndexedDb from "@effect/platform-browser/IndexedDb";
import * as IndexedDbTables from "@party-stack/indexeddb-ontology-storage/tables";
import { Tables, Table } from "@party-stack/ontology-storage/tables";
import { Effect, Layer } from "effect";

const storage = IndexedDbTables.layer({ databaseName: "my-app-tables" }).pipe(
    Layer.provide(IndexedDb.layerWindow)
);
const drafts = Table.make<{ title: string }>({ name: "drafts" });

const program = Effect.gen(function* () {
    const tables = yield* Tables;
    yield* tables.put(drafts, "draft-1", { title: "Inspect equipment" });
    return yield* tables.get(drafts, "draft-1");
});
await Effect.runPromise(program.pipe(Effect.provide(storage)));
```

The layer opens a scoped connection and closes it when released. Use a shared
application runtime/layer scope for repeated operations. `make` is also available
inside `Effect.scoped` when constructing services directly. A versionchange event
closes the older connection. Blocked opens fail explicitly rather than waiting
forever. Choose a dedicated database name; the existing TanStack persistence
database has a different layout and is not automatically migrated.

Read/write transactions cover all the partition's stores. The adapter queues requests and
issues them from IndexedDB request callbacks; a small sentinel request keeps the
transaction alive across Effect scheduler yields. This matters because a pending
transaction can still be inactive in an unrelated event-loop task. The queue
preserves atomicity across those yields and is covered by the native browser
contract. Keep transaction bodies short and avoid network/timer work while they
hold storage access. Connection ownership can be centralized in a worker later.

For non-window runtimes/tests, provide an `IndexedDb.IndexedDb` value constructed
with `IndexedDb.make({ indexedDB, IDBKeyRange })`. No globals are captured at import.

Run:

```sh
pnpm exec vp run @party-stack/indexeddb-ontology-storage#test
pnpm exec vp run @party-stack/indexeddb-ontology-storage#test:browser
pnpm exec vp run @party-stack/indexeddb-ontology-storage#bench:browser
```

See the [core README](../ontology-storage/README.md) for value support, query semantics,
transaction rules, and the separate sparse-overlay helpers.

## Native multiEntry layout

`make({ databaseName })` opens version 3. Each logical index contributes
`[table, index, value, key]` tuples to a single native multiEntry index.
An index created on an empty table is stored on the row. Forward scalar
windows and single membership buckets can fetch keys and payloads in one
`getAll`. Ownership probes use `getAllKeys`. Key cursors provide continuation
tokens and reverse scans without cloning the entire row.

Adding an index to a populated table stores compact records alongside the rows.
Their primary keys start with `[table, index]` instead of a string, so they cannot
collide with a data row. The planner fetches the selected rows separately.
When the engine supports `IDBIndex.getAllRecords`, scalar range scans and
descending pages fetch at most 128 compact records per request. Each record
includes the exact index key for continuation. Engines without that method,
indexes stored inline and multi-value projections use key cursors for these
scans so the driver avoids cloning large values while selecting candidates.
Installation decodes each existing row once. Removal deletes a range of compact
records, leaving the original payloads intact. For sorted bulk writes, the driver
compares bounded pages of compact records and skips unchanged projections.
Dropping an inline index still rewrites the affected rows.

The upgrade from v1 converts the old entries in pages of 128 rows in one exclusive
version change. It writes each indexed row once, requires no application codecs and
deletes the entries store on success. Plan for temporary disk space and a long
exclusive transaction on large stores. An existing v2 store already has inline
projections. The version bump fences out both v1 and v2 writers. Close other
clients and retry a blocked open explicitly. Aborts preserve the previous version.
No change to the partition name, encryption keys or OPFS is required.

See [measurements and reproduction](benchmarks/2026-12-21-multi-entry.md) for
deep reads, index creation, edits and removal. The [v1/v2 comparison](benchmarks/2026-12-20-layouts.md)
includes the original cost of converting the entries store.

## Planner and measurements

The explicit `@party-stack/ontology-storage/planner` subpath supplies planning and
query execution to IndexedDB and the optional memory backend. It ports the
existing persistence adapter's lookup/AND/OR plan structure, native count
estimates, bounded scans, prefix ranges, descending tie grouping, and lowercase
companion indexes. The new planner can stop intersecting once it has a small
candidate set and evaluate the residual on those rows instead. Every result is
checked against the complete predicate; an OR branch without a usable index
requires a full scan. Compound/computed expression indexes are deferred.

The planner contract runs against fake IndexedDB and native Chromium. It spies
on actual IDB requests to verify bounded hydration, zero-read empty intersections,
batched entry reads, selective-first execution, and LIKE/ILIKE maintenance after
updates/deletes. Behavioral fixtures also cover cursors and tied descending pages.

The browser benchmark compares indexed Tables, unindexed Tables, and the existing
TanStack persistence adapter, plus the memory backend, on the same 10,000 rows. It verifies results before
timing equality, AND/OR, IN, LIKE/ILIKE, and ascending/descending windows. Benchmark
comparisons concern subset reads; the older adapter additionally owns replication
cache metadata and uses a different value encoding.

See the [recorded Chromium measurements](benchmarks/2026-10-19-chromium.md) for
latencies, sample counts, and comparison limits.
