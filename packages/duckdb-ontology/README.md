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

### Writable actions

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
This adapter supplies no journal or automatic change capture. See the
[desktop storage example](../../apps/desktop/src/storage.test.ts) for an insert and a grouped read.
