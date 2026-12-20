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

The main `make(model, options)` / `layer(model, options)` expose `OntologyStorage`.
The explicit `/tables` entry retains the raw engine `make(options)` / `layer(options)`
for driver conformance and infrastructure composition. Its detailed implementation
and setup reference is in [TABLES.md](./TABLES.md).

See [ontology-storage](../ontology-storage/README.md) for the object API, transactions,
schema drift guards, and the attachment/GC boundary. The runtime supplies blob
storage and the scheduler. See [owned store adapters](../../specs/2026-12-04-backend-layering/owned-store.md)
for the experimental PostgreSQL logical capture provider.
