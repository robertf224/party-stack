---
"@party-stack/ontology-replica": patch
"@party-stack/dependency-patches": minor
"@party-stack/ontology": minor
"@party-stack/ontology-spec": minor
"@party-stack/ontology-storage": patch
"@party-stack/ontology-backend": patch
---

Grow ordered live queries by increasing the limit or move to the next window with `.after([sortValue, primaryKey])` using the shared TanStack DB patch. The replica reuses fresh coverage, requests only the missing rows and verifies the boundary again after edits. When the missing rows come back short it reads the whole window again at one time, so the end of a list never hides a row that moved between the two reads. A live cursor without the primary key, or with a date, timestamp or otherwise mismatched value, is rejected instead of skipping rows.

Use `.distinct(key)` in typed queries for the values of a string, number or boolean key, like SQL's `SELECT DISTINCT`, and `.distinct(key).limit(n)` for at most `n` of them. It resolves to an array of values on its own, in a batch and nested in another query, including over a link, typed as the key with absent and `null` as one `undefined`. Ask for one more value than you show to know whether there are more. A source that can't group exactly fails the read: `NotImplemented` without native grouping, or `InvalidResponse` with the `inexactAggregateIssue` code, exported by `@party-stack/ontology` and kept across RPC, for an estimate or dropped groups.
