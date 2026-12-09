---
"@party-stack/ontology": minor
"@party-stack/ontology-react": minor
---

Add `LiveOntology.liveQuery`, which keeps a query live as a store (`get`, `subscribe`, `ready`). It takes what `query` takes. The same query with the same input values returns the same handle, root queries shared between documents run once, and a handle stays live a few seconds after its last subscriber leaves. A row's aggregates over a link run as one grouped query, and a page whose filter and order read only its own row is taken before its joins. `@party-stack/ontology-react` adds `useLiveQuery`, which suspends until the first result, and `useLiveQueryState`, which doesn't; both keep the previous results, marked `stale`, while new inputs load.
