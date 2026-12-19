---
"@party-stack/runtime": minor
"@party-stack/durable-object-runtime": minor
"@party-stack/sql-ontology-storage": minor
---

Migrate to @party-stack/durable-object-runtime. Import storage helpers from /storage and OntologyDurableObject from /alchemy. For custom hosts, replace makeDurableObjectOntologyStorage and makeAlchemyOntology with makeDurableObjectRuntime from the package root and provide its result to makeOwnedBackend. After registering sources, run `runtime.scheduler.start`. In the platform alarm handler, await `runtime.scheduler.wake` to run due work and rearm the next deadline. The SQLite adapter can bind native transaction services so alarm changes commit with Tables writes. Alchemy ontology resources run scheduled GC through this runtime and preserve progress across activations.
