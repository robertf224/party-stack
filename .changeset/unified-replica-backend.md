---
"@party-stack/ontology-backend": minor
"@party-stack/ontology-replica": minor
"@party-stack/ontology-server": minor
"@party-stack/ontology": minor
"@party-stack/ontology-storage": minor
"@party-stack/connect": minor
"@party-stack/duckdb-ontology": minor
"@party-stack/foundry-ontology": minor
"@party-stack/salesforce-ontology": minor
---

Pass one backend to replicas, registrations and hosts. A client now exposes parent sessions and pending-action handoff through `client.backend.speculative`. Pass `backend: client.backend` and remove the separate `source` option. Backend factories return the backend directly. Provide `ReplicaUpstream` with `{ backend, authentication? }` and omit `kind`.

This removes `OntologySource`, `ReplicaConnection` and `client.replication`. Use `SpeculativeReplication` for the optional session operations. Private ports can pass `replica`, `enableRealtime: true`, `dangerouslyAllowInternalAccess: true` and `authorize` to `serveOntologyWorker` to serve child sessions without exposing upstream queries. Workers enforcing a policy require a projected backend. The replication discriminator in `client.description.replication` is unchanged.

Upgrade RPC clients and servers together to protocol v3. Use `backend.query(document, { inputs })` for finite results and `backend.query(subset)` for complete objects with coverage metadata. Replace `watchSubset(subset)` with `watch(objectDocument(subset))`. Native adapters negotiate documents with `supports`, `execute` and `watch`. Row adapters can supply physical `scan` and `group` readers. Foundry and Salesforce project columns in eligible reads.

One Subscribe RPC carries either committed selections or parent views. Replace view inspection flags with `selection.system: [objectSubset("PendingAction")]`. Outbox controls now use system actions. Bind retry safety per action, scope a journal with `changes.objectTypes`, share dataset polls with `makeVersionPoll`, and query journal metadata with `queryChanges`.
