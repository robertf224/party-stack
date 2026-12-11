---
"@party-stack/ontology": minor
---

A replica's TanStack DB collections now mirror the replica. Each collection holds every row the replica makes visible for its object type, predictions included, and applies the replica's changes as they happen, deletions by garbage collection included. A query's `loadSubset` acquires the matching replica demand and resolves once the replica's coverage proves it and the mirror has caught up to that point; `unloadSubset` releases the demand. Which rows exist is now decided only by the replica: releasing a query no longer removes rows from the collection, and a collection can show cached rows the replica still holds. The per-query observation sharing that rebuilt this membership inside the collection is removed.
