---
"@party-stack/ontology": minor
"@party-stack/ontology-spec": minor
"@party-stack/ontology-storage": patch
"@party-stack/ontology-backend": patch
---

Use `ontology.page(...)` for bounded live results with cached snapshots, cancellation and a stable continuation cursor. Pass a typed query ending in `.distinct(...)` to `ontology.query` for exact filtered scalar choices with an explicit completeness flag. Preserve a safe issue code across query boundaries so callers can identify inexact grouping without matching an error message.
