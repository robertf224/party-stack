---
"@party-stack/ontology-spec": minor
"@party-stack/ontology": minor
---

A typed query builder. `queryBuilder<Ontology>()` builds Query IR from an ontology's generated types: `from`, `where`, `groupBy`, `aggregate`, `orderBy`, `limit`, `select` and nested queries, with the expressions and aggregates as its methods. The result type is inferred, and row reads outside an aggregate in a grouped query fail to compile. `LiveOntology.query` accepts its documents and resolves to their result type.
