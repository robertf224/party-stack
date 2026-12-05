# @party-stack/duckdb-ontology

A read-only ontology backend over DuckDB relations. Subsets and grouped queries compile to SQL
through `@party-stack/ontology-sql` and run in DuckDB, so aggregates never read rows into memory.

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

The executor is injected: run DuckDB in process, in a query service, or as WebAssembly. A
relation can be an Effect, resolved per request, for file lists that change. The DuckDB SQL
dialect is exported as `duckdb`.
