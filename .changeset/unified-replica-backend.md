---
"@party-stack/ontology-backend": minor
"@party-stack/ontology-replica": minor
"@party-stack/ontology-server": minor
"@party-stack/ontology": minor
"@party-stack/ontology-storage": minor
"@party-stack/foundry-ontology": minor
"@party-stack/salesforce-ontology": minor
---

Pass one backend to replicas, registrations and hosts. A client now exposes parent sessions and pending-action handoff through `client.backend.speculative`. Pass `backend: client.backend` and remove the separate `source` option. Backend factories return the backend directly. Provide `ReplicaUpstream` with `{ backend, authentication? }` and omit `kind`.

This removes `OntologySource`, `ReplicaConnection` and `client.replication`. Use `SpeculativeReplication` for the optional session operations. Private ports can pass `replica`, `enableRealtime: true`, `dangerouslyAllowInternalAccess: true` and `authorize` to `serveOntologyWorker` to serve child sessions without exposing upstream queries. Workers enforcing a policy require a projected backend. The replication discriminator in `client.description.replication` is unchanged.

Adapters can negotiate scan shapes, execute projected reads, bind operations and retry safety per action, declare journal coverage by type, and share dataset refresh checks. Foundry and Salesforce now request selected properties for eligible finite queries. New optional RPC description fields carry action capabilities and scoped journal types. The privileged system ontology exposes pending action summaries and controls. Use `queryChangePage` to query commit and edit metadata on an authorized journal page.
