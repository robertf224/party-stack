# @party-stack/sql-ontology-storage

Ontology-aware storage using the ported Tables driver. Build a storage model from
ontology definitions and generated Effect codecs:

```ts
import { makeStorageModel } from "@party-stack/ontology-storage";
import * as SqlStorage from "@party-stack/sql-ontology-storage";
import { Effect } from "effect";
import { objectSchemas } from "./generated/effect.js";
import ir from "./ontology.js";

export const makeStorageLayer = Effect.gen(function* () {
    const model = yield* makeStorageModel({ namespace: "my-app", ir, schemas: objectSchemas });
    return SqlStorage.layer(model, { prefix: "app_storage" });
});
```

Supply an Effect SqlClient layer for SQLite or PostgreSQL. Install an ontology
module to use [typed tables and compound indexes](./COLUMNS.md). Unversioned models
keep the generic layout. Their array projections use GIN on PostgreSQL and
`json_each` on SQLite. A query is paginated in SQL only when its order and
predicates are exact. Residual filtering always precedes the final limit.
Both dialects support [exact semijoins and grouped reductions](COLUMNS.md#reducing-results-in-the-database).
PostgreSQL modules also use native booleans, named domains and flat scalar arrays.
Opening a module with an older physical description may take a write lock while
existing values are converted. Include this when budgeting a deployment window.

The main `make(model, options)` / `layer(model, options)` expose `OntologyStorage`.
The explicit `/tables` entry retains the raw engine `make(options)` / `layer(options)`
for driver conformance and infrastructure composition. Its detailed implementation
and setup reference is in [TABLES.md](./TABLES.md).

See [ontology-storage](../ontology-storage/README.md) for the object API, transactions,
schema drift guards, and the attachment/GC boundary. The runtime supplies blob
storage and the scheduler. See [owned store adapters](../../specs/2026-12-04-backend-layering/owned-store.md)
for the experimental PostgreSQL logical capture provider. A [shared replication manager](./REPLICATION.md) can consume one slot across tenant namespaces.

## Building PostgreSQL indexes online

```ts
import { prepareOwnedUpgrade } from "@party-stack/ontology-backend/owned";
import { makePostgresMigrations } from "@party-stack/sql-ontology-storage/postgres-migrations";

Effect.gen(function* () {
    const migrations = yield* makePostgresMigrations({ prefix });
    const deployment = yield* prepareOwnedUpgrade({
        namespace,
        operationId,
        expected: { revision: "1", generation: 1 },
        module: releaseWithCompoundOrder,
        store: { migrations },
    });
});
```

Use the PostgreSQL `SqlClient` and prefix that supply the serving Tables service.
Provide the original `capture` in `store` too when it is in use. Keep the database,
schema search path and table prefix stable. The adapter requires a direct connection
or session pooling for PostgreSQL advisory locks and concurrent DDL. Its role must
be able to build and rename indexes and create a small receipt table named
`<prefix>_index_builds` in the current schema. Receipts persist so a late worker
cannot recreate a cancelled build.

The adapter accepts additive ordered indexes over existing typed columns. For
example, a required integer priority and a previously indexed title can share a
new compound order. A new string comparison column needs a backfill. The adapter
declines such a plan before submission and the ordinary installer prepares it.
Check `(yield* deployment.status).managed` to see which executor was chosen. For
a very large shared table, schedule the ordinary install in a suitable write window
if building a new access path under its activation fence would be too expensive.

On `advance()` the provider creates staging indexes with
[`CREATE INDEX CONCURRENTLY`](https://www.postgresql.org/docs/18/sql-createindex.html#SQL-CREATEINDEX-CONCURRENTLY).
One call can wait for a long build. Reserve an appropriate worker and SQL timeout.
Uses of `limit` on the portable copy path do not bound DDL. An interrupted build
can leave an invalid index. Retrying checks the [index catalog](https://www.postgresql.org/docs/18/catalog-pg-index.html),
drops an invalid staging index of the expected shape and builds it again.
An unexpected relation or key definition stops the operation. Inspect the conflict
before retrying. No provider operation drops a differently shaped index to resolve
a name collision.

After `ready` request `advance({ desired: "active" })` to check the staging
indexes and rename them in the same transaction that records the module.
Cancellation drops staged indexes outside that transaction, including after a
lost reply. See [managed changes](../ontology-storage/MIGRATIONS.md#giving-a-provider-the-operation)
for restart and cancellation semantics.
