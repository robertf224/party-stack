---
"@party-stack/ontology-backend": minor
"@party-stack/ontology-replica": minor
"@party-stack/ontology-server": minor
"@party-stack/ontology": minor
---

Pass one backend to replicas, registrations and hosts. A client now exposes parent sessions and pending-action handoff through `client.backend.speculative`. Pass `backend: client.backend` and remove the separate `source` option. Backend factories return the backend directly. Provide `ReplicaUpstream` with `{ backend, authentication? }` and omit `kind`.

This removes `OntologySource`, `ReplicaConnection` and `client.replication`. Use `SpeculativeReplication` for the optional session operations. Private ports can pass `replica`, `enableRealtime: true`, `dangerouslyAllowInternalAccess: true` and `authorize` to `serveOntologyWorker` to serve child sessions without exposing upstream queries. Workers enforcing a policy require a projected backend. The RPC wire format and `client.description.replication` are unchanged.
