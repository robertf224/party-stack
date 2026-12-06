---
"@party-stack/ontology-spec": minor
"@party-stack/ontology": minor
---

A typed query without `select` returns whole objects, typed as its object type, at the root, nested, or with `first()`. Pins take such queries directly, so a download needs no empty `.select(() => ({}))`. `compileQuery(query, { wholeRows: false })` compiles unselected queries with no selection, as pins do.
