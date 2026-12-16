---
"@party-stack/durable-object-ontology-storage": minor
"@party-stack/sql-ontology-storage": minor
---

Use makeDurableObjectRuntime from the /runtime entry point to share a native alarm across deadline sources. The SQLite adapter can bind native transaction services so alarm changes commit with Tables writes. Alchemy ontology resources run scheduled GC through this runtime and preserve progress across activations.
