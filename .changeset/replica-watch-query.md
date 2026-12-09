---
"@party-stack/ontology-replica": minor
"@party-stack/ontology-backend": minor
"@party-stack/ontology-server": minor
"@party-stack/ontology-storage": minor
---

Keep query documents live in the replica. `ReplicaService.watchQuery(document, { inputs })` streams the document's result, again each time it could have changed. A replica whose backend watches queries forwards the whole document there: the RPC backend does when the endpoint has a replica (`watchQueries` in its description, the new `WatchQuery` method), so an app's child replica asks its worker's replica with one request per document. Otherwise the replica evaluates the document over its own state, holding demand for what it reads; equality lookups the shared executor makes per parent row are loaded as one `in` subset per link, a pass loads its subsets concurrently, and a change re-evaluates the document only when it touches a row the last evaluation read or one that now matches a filter it read through. The engine reports the rows each visible commit changed (`visibleChangedRows`), keys each subset once, and `@party-stack/ontology-storage` exports `matches` and caches compiled input schemas and document validation per definition and document.
