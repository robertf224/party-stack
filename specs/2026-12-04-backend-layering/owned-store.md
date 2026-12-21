# Owned store adapters

Pass `store` to `makeOwnedBackend` to opt in to native operations on the current runtime.
The runtime still owns Tables, transaction scope, byte storage and the scheduler.
The [adapter contract](../../packages/ontology-backend/src/owned.ts) describes what a
database can accelerate. A query can decline by returning `undefined` before starting I/O.
Native capture and physical migration planning can decline at the initial binding.
Once the store accepts work, any error reaches the caller. The backend never retries
accepted work with another implementation.

## Reads

```ts
const store: OwnedStoreAdapter = {
    // Optional, cheap planning information. Omit the key for value-dependent support.
    supports: (document) => ({ execute: engine.support(document) }),
    capabilityKey: (document) => engine.invariantKey(document),
    estimateRows: (fragment) => engine.estimateRows(fragment),
    indexes: (objectType) => engine.readyIndexes(objectType),

    // Both native and remaining reads share one guarded transaction.
    execute(document, { tx, inputs, context, readLimits }) {
        const plan = engine.compile(document)
        if (plan) return engine.run(plan, { tx, inputs, context, readLimits })
    },

    // A maintained result can be supported independently of a finite plan.
    liveQuery(document, settings) {
        if (engine.canMaintain(document)) return engine.observe(document, settings)
    },
}
```

Here `engine` represents the database adapter. The shared planner validates the query and
inputs, offers the full document and splits independent roots when necessary. The call to
`execute` chooses a plan synchronously. Return an Effect that does the database work.
The planner builds local indexes only for roots left to the portable evaluator. It then
opens one snapshot and runs both parts inside it. Composing `tx.get` in the planning
callback is safe. Running that Effect before or after this snapshot fails. A correlated
child stays with its parent. Only exact projections may replace the evaluator. An inexact
candidate scan still needs its residual filter, ordering and window.

A live query starts with a reset covering every unconditional root. Allocate and release
resources in the stream's scope. The database may provide maintenance without supplying
entity retention. Whole objects, resume cursors, speculation and acknowledgements follow
the separate delivery contract. Both the initial read and each native emission are fenced
against the active definition. A private result stream cannot be forwarded through an
authorization policy. The server evaluates grants in its snapshot and computes changes
from the authorized result.

## Appending and expiring objects

```ts
const backend = yield* makeOwnedBackend({
    module: events,
    store,
    rowRetention: { Event: { by: "recordedAt", retainMs: 7 * 86_400_000 } },
})

yield* backend.storage.transaction(tx => tx.append("Event", batch))
```

Use `append` for new keys. A duplicate, invalid row or failed write aborts the transaction.
The built-in implementation uses Tables batch writes. A native `append` hook receives
the physical target, transaction and validated rows. It must preserve primary keys, values,
indexes and change tokens. Later writes to the same key replace its earlier journal entry
within that transaction. An action receipt describes the final affected keys.

Row retention is opt-in per type. Use a required timestamp. A maintenance pass removes
up to 100 rows per type strictly before the cutoff. The native `expire` hook receives
the cutoff and bounded query. It must return all removed keys. The shared implementation
can use an ordered index and batch deletion. In both cases the authority changes attachment
roots and publishes the deletes with the rows. Row retention, replay history and action
receipt lifetimes are independent. Run the host's scheduler to perform periodic maintenance.

## Change capture

Use the built-in journal by default. A `store.capture` factory may bind a log that
covers all types in this namespace. On first open it can inspect the database and decline.
The authority persists the choice. A journal stays a journal when privileges change.
A previously bound native log must reopen with the same identity. Switching logs requires
a coordinated snapshot and a new cursor boundary.

Each commit publishes one revision shared by the rows, receipt and feed. A native
`tag` call joins that write transaction. It includes the operation ID, previous committed
revision and final ordered keys. Row values come from the log. The small head row is
updated in the same transaction. A snapshot reads it along with the objects. A page
includes only commits after the caller's position and through the snapshot head.
The previous revision links across aborted sequence allocations. A missing link means
the reader needs a fresh coordinated snapshot. A caller may ask for the same page twice.

The [PostgreSQL experiment](../../packages/sql-ontology-storage/src/postgres-capture.ts)
uses transactional logical messages and the [pgoutput wire format](https://www.postgresql.org/docs/18/protocol-logicalrep-message-formats.html).
It exercises an existing publication of the rows table and a dedicated logical slot on
PostgreSQL 18. The tag contains no second copy of object values. Each batch is assembled
from actual insert, update and delete records. Internal rows are ignored.

```ts
// The SqlClient in scope must also back the runtime's Tables service.
const capture = yield* makePostgresCapture({ prefix, publication, slot })
const owner = yield* makeOwnedBackend({ module, store: { capture } })
```

The [shared replication manager](../../packages/sql-ontology-storage/REPLICATION.md)
can consume one dedicated slot for all authorities using the same database and prefix.
It persists filtered replay batches and a checkpoint before acknowledging WAL. Pass
`mode: "shared"` to the reader after initializing the operator. Test this on a disposable
database first.

The direct mode in the example above uses
[non-consuming reads](https://www.postgresql.org/docs/18/functions-admin.html#FUNCTIONS-REPLICATION)
that revisit retained WAL. The owner enforces replay windows. A database operator still
owns physical retention, replication access, reader fan-out, lag monitoring and slot
removal. An abandoned slot can retain WAL indefinitely. The test fixture creates and
releases its own publication and slot. Nothing provisions a slot on application startup.
Run SQL tests with the default disposable container or point `PARTY_STACK_TEST_POSTGRES_URL`
at a disposable PostgreSQL 18 cluster configured for logical replication and a test
superuser. Never point it at an application database.

## Managed schema changes

Supply `store.migrations` to `prepareOwnedUpgrade` for [provider-managed physical
changes](../../packages/ontology-storage/MIGRATIONS.md#giving-a-provider-the-operation).
The host still owns approval, version binding and the active generation.
`makePostgresMigrations` handles concurrent B-tree creation over already maintained
columns and rechecks readiness under the activation fence. An adapter can decline
before the deployment is reserved. Recovery uses the original executor and operation ID.
