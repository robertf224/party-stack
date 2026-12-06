---
"@party-stack/ontology-spec": minor
"@party-stack/ontology": minor
---

A typed query without `select` returns whole objects, typed as its object type, at the root, nested, or with `first()`. Pins take such queries directly, so a download needs no empty `.select(() => ({}))`. `compileQuery(query, { entityMode: true })` compiles a document that names objects rather than returning values, as pins and policy grants are: an unselected query selects nothing, so a pin retains the whole object and a grant exposes only its key.
