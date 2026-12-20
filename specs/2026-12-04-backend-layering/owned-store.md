# Owned store adapters

Pass `store` to `makeOwnedBackend` to opt in to native operations on the current runtime.
The runtime still owns Tables, transaction scope, byte storage and the scheduler.
The [adapter contract](../../packages/ontology-backend/src/owned.ts) describes what a
database can accelerate. Each hook can decline by returning `undefined` before starting I/O.
Once an operation starts, its errors reach the caller. The backend never retries it with
another implementation.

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
inputs, offers the full document and splits independent roots when necessary. A correlated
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
