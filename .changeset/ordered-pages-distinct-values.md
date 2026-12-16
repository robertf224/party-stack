---
"@party-stack/ontology-replica": patch
"@party-stack/dependency-patches": minor
"@party-stack/ontology": minor
"@party-stack/ontology-spec": minor
"@party-stack/ontology-storage": patch
"@party-stack/ontology-backend": patch
---

Grow ordered live queries by increasing the limit or move to the next window with `.after([sortValue, primaryKey])` using the shared TanStack DB patch. The replica reuses fresh coverage, requests only the missing rows and verifies the boundary again after edits. When the missing rows come back short it reads the whole window again at one time, so the end of a list never hides a row that moved between the two reads. A live cursor without the primary key, or with a date, timestamp or otherwise mismatched value, is rejected instead of skipping rows.

Use `.distinct()` in typed queries, batches and nested selections for grouped scalar choices with a completeness flag, which counts absent and null as one missing value. A standalone read distinguishes unsupported or inexact grouping from an empty result. Inside a batch or another query the result type is always exact, and `.distinct()` is unavailable after `.orderBy()` or `.offset()` and on related rows.
