---
"@party-stack/ontology-backend": minor
---

Remove `makeOntologyBackend`'s `aggregation` option. A provider backend always pushes grouped queries down, and one it cannot aggregate fails `NotImplemented` rather than reading every row to group in memory. A per-query opt-in can come later with query planning.
