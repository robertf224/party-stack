# @party-stack/indexeddb-ontology-storage

Ontology-aware storage using the ported Tables driver. Build a storage model from
ontology definitions and generated Effect codecs:

```ts
import * as IndexedDbStorage from "@party-stack/indexeddb-ontology-storage";
import { makeStorageModel } from "@party-stack/ontology-storage";
import { Effect } from "effect";
import { objectSchemas } from "./generated/effect.js";
import ir from "./ontology.js";

export const makeStorageLayer = Effect.gen(function* () {
    const model = yield* makeStorageModel({ namespace: "my-app", ir, schemas: objectSchemas });
    return IndexedDbStorage.layer(model, { databaseName: "my-app" });
});
```

Supply `IndexedDb.layerWindow` from `@effect/platform-browser/IndexedDb` in a
browser, or an injected IndexedDb platform in tests. Transactions retain the
existing request scheduling/commit handling and user-space index planner.

The built-in [multiEntry layout](./TABLES.md#native-multientry-layout) opens
version 3. This is an exclusive upgrade for older databases. Close older clients
before opening a partition and allow time for existing v1 rows to convert.

The main `make(model, options)` / `layer(model, options)` expose `OntologyStorage`.
The explicit `/tables` entry retains the raw engine `make(options)` / `layer(options)`
for driver conformance and infrastructure composition. Its detailed implementation
and setup reference is in [TABLES.md](./TABLES.md).

See [ontology-storage](../ontology-storage/README.md) for the object API, transactions,
schema drift guards, and the attachment/GC boundary. This initial port does not
provide blob bytes, automatic cache eviction, or schema migrations.

## Bounded reads

Run `vp test bench --project browser --run src/keyset.browser.bench.ts` here
to measure a page of 101 rows starting 90% of the way into 10,000 and 100,000
rows. The Chromium benchmark checks each page against deterministic keys
before timing it. It tests both primary-key order and an indexed title with
2,500 ties followed by the primary key. Setup and index writes are excluded.
