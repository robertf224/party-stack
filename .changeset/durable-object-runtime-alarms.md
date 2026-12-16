---
"@party-stack/durable-object-runtime": minor
"@party-stack/sql-ontology-storage": minor
---

Migrate to @party-stack/durable-object-runtime. Import storage helpers from /storage and OwnedOntologyDurableObject from /alchemy. The previous factory name remains available as an alias. Use makeDurableObjectRuntime from the package root to share a native alarm across deadline sources. The SQLite adapter can bind native transaction services so alarm changes commit with Tables writes. Alchemy ontology resources run scheduled GC through this runtime and preserve progress across activations.
