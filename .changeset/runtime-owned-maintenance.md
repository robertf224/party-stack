---
"@party-stack/ontology-backend": minor
"@party-stack/ontology": minor
"@party-stack/connect": minor
"@party-stack/ontology-replica": patch
"@party-stack/sql-ontology-storage": minor
---

Use makeOwnedBackend from /owned with a Runtime in scope. This replaces the storage constructor and removes the /storage entry point. The SDK mutator adapter also requires Runtime. Start the scheduler once after installing all sources. Owned GC keeps its progress across restarts.

SQLite storage now exposes its byte service for runtime construction. Supply a runtime to low-level Connect store and backend constructors in place of Tables.
