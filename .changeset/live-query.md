---
"@party-stack/ontology": minor
"@party-stack/ontology-react": minor
---

Add `LiveOntology.liveQuery`, which keeps a query live as a store (`get`, `subscribe`, `ready`), through the view's replica (`ReplicaService.watchQuery`): one request per document. It takes what `query` takes. The same query with the same input values returns the same handle, a handle stays live a few seconds after its last subscriber leaves, and each result shares its unchanged rows with the previous one. `@party-stack/ontology-react` adds `useLiveQuery`, which suspends until the first result, and `useLiveQueryState`, which doesn't; both keep the previous results, marked `stale`, while new inputs load.
