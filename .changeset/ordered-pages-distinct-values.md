---
"@party-stack/ontology-replica": patch
"@party-stack/dependency-patches": minor
"@party-stack/ontology": minor
"@party-stack/ontology-spec": minor
"@party-stack/ontology-storage": patch
"@party-stack/ontology-backend": patch
---

Grow ordered live queries by increasing the limit or move to the next window with `.after([sortValue, primaryKey])` using the shared TanStack DB patch. The replica reuses fresh coverage, requests missing rows and verifies the boundary again after edits. Use `.distinct()` in typed queries, batches and nested selections for grouped scalar choices with a completeness flag. A standalone read distinguishes unsupported or inexact grouping from an empty result.
