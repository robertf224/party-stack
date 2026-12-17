---
"@party-stack/ontology-backend": minor
"@party-stack/ontology-spec": minor
"@party-stack/ontology-storage": patch
"@party-stack/ontology": minor
"@party-stack/connect": minor
"@party-stack/ontology-replica": patch
"@party-stack/sql-ontology-storage": minor
---

Use makeOwnedBackend from /owned with a Runtime in scope. This replaces the storage constructor and removes the /storage entry point. Replace makeStorageOntologyBackend with makeOwnedBackend({ ir, ...adaptSdkHandlers({ ir, mutators, functions }) }). Omit the adapter for declarative actions. Start the scheduler once after installing all sources. Owned GC keeps its progress across restarts.

SQLite storage now exposes its byte service for runtime construction. Supply a runtime to low-level Connect store and backend constructors in place of Tables.

Use hasAttachments from ontology-spec/utils to skip blob root queries for object types without attachments. This keeps independent PostgreSQL writes concurrent.
