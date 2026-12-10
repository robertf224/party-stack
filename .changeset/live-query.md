---
"@party-stack/ontology": minor
"@party-stack/ontology-react": minor
---

Add `LiveOntology.liveQuery`, which keeps a query live as a store (`get`, `subscribe`, `ready`) through the view's replica (`ReplicaService.watchQuery`). It takes what `query` takes. The same query with the same input values returns the same handle, a handle stays live a few seconds after its last subscriber leaves, and each result shares its unchanged rows with the previous one. A document with several roots is `partial` while some roots are complete and others (`pending`) still sync; `ready` settles with the first complete result. `@party-stack/ontology-react` adds `useLiveQuery`, which suspends until the first complete result, and `useLiveQueryState`, which doesn't and reports `partial` states; both keep the previous results, marked `stale`, while new inputs load.
