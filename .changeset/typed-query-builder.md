---
"@party-stack/ontology-spec": minor
"@party-stack/ontology": minor
---

Typed queries. `query<Ontology>().from({ task: "Task" })` builds Query IR from an ontology's generated types, with expressions and aggregates (`eq`, `count`, `related`, `map`, …) as plain functions. Aliases name the IR's bindings; `query<Ontology>().inputs({...})` declares inputs up front and returns references to them, which any query from its `from` reads and requires; `context` reads the session's context, typed; rows are proxies, so struct fields read as `project.site.city`; links are followed by name with `related(row, "link")`; grouped queries read keys by name (`.groupBy(({ task }) => ({ status: task.status })).select(({ status }) => …)`); `caseWhen` picks a value by condition and `selectCase` includes fields by condition, typed as a union of arms; `timeBucket`'s time zone and origin take expressions. Result types are inferred (`QueryResult<typeof query>`), as are the inputs a query requires (`QueryInputs<typeof query>`), and reads outside their scope fail to compile. `LiveOntology.query` takes a typed query, or a record of them, requires the inputs it reads, and resolves to its result type.

Generated ontology types now include each object type's `links`, with their target type and cardinality.

Breaking: the low-level IR builders and query helpers moved from `@party-stack/ontology-spec/query` and `@party-stack/ontology/query` to `…/query/ir`. Update imports of `field`, `sub`, `selectField`, `ObjectSubset`, `validateQueryDocument` and the other helpers to the new path.
