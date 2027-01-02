# @party-stack/duckdb-ontology

An ontology backend over DuckDB relations. Subsets and grouped queries compile to SQL
through `@party-stack/ontology-sql` and run in DuckDB. Only aggregate results need to
cross the connection. Relations are read-only by default.

```ts
import { DuckDBInstance } from "@duckdb/node-api";
import { makeDuckDbBackend } from "@party-stack/duckdb-ontology";
import { nodeExecutor } from "@party-stack/duckdb-ontology/node";

const connection = await (await DuckDBInstance.create(":memory:")).connect();
const backend = makeDuckDbBackend({
    ir,
    executor: nodeExecutor(connection),
    tables: { Span: { relation: "read_parquet(['spans.parquet'])" } },
});
```

The injected executor can run DuckDB in process, in a query service, or as WebAssembly. A
relation can be an Effect, resolved per request, for file lists that change. The DuckDB SQL
dialect is exported as `duckdb`.

## Owned storage

Use the Tables driver for an ontology whose actions, receipts and history
belong to Party Stack. The host chooses a database for each storage binding.
The application only needs its logical name.

```ts
import { makeDuckDbTables } from "@party-stack/duckdb-ontology/node";
import { isolated, owned } from "@party-stack/ontology/module";
import { Platform, Runtime, RuntimePartition } from "@party-stack/runtime";
import { Effect, Layer } from "effect";

const analytics = Platform.layer(
    Layer.effect(
        Runtime,
        Effect.gen(function* () {
            const partition = yield* RuntimePartition;
            const { connection, blobBytes } = yield* acquireTenantResources(partition);
            return yield* Runtime.make({
                tables: yield* makeDuckDbTables({ connection, database: "events" }),
                blobBytes,
            });
        })
    )
);
const platform = defaultPlatform.pipe(Platform.withStorage("analytics", analytics));
const traces = owned(telemetry, {
    storage: isolated("analytics"),
    history: { maxCommits: 0 },
});
```

The host supplies `acquireTenantResources`. Give each partition a dedicated
connection and a separate catalog or prefix. Attach the database before
acquisition and keep the connection open for the lifetime of the runtime.
Only one writer can own each prefix. The driver serializes transactions on
a connection. It cannot coordinate writers in other processes.

For eligible scalar columns the driver compiles scans, ordered windows and
aggregates to SQL. Declared ordered indexes use DuckDB indexes. On DuckLake,
the first compatible declaration selects a sort order for new writes. Remaining
declarations use portable entries. Automatic indexes can be skipped where
columnar execution already handles a read. Membership and uniqueness still
use portable checks. An explicit change of storage or replay mode needs a
migration. Watch-only stores cannot perform online catch-up.

### Writable external relations

Use `action(name)` to bind only the actions that the application can implement.
For example, a dashboard can read from a view and append events to a DuckLake table
on the same connection. A Parquet scan alone provides no way to infer a write target.

```ts
const backend = makeDuckDbBackend({
    ir,
    executor: nodeExecutor(connection),
    tables: { Span: { relation: "events.spans" } },
    action: (name) => (name === "record" ? { supportsIdempotency: false, apply: appendSpan } : undefined),
});
```

The binding owns parameter validation, transactional writes and receipts. Declare
idempotency only if the writer can safely replay a request with the same operation ID.
This adapter supplies no journal or automatic change capture. The
[desktop storage example](../../apps/desktop/src/storage.test.ts) exercises
the owned path, including a retried write, an aggregate and a restart.
