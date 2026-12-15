---
"@party-stack/ontology": minor
"@party-stack/ontology-storage": patch
"@party-stack/ontology-backend": patch
---

Add `orderedPage` for bounded live results with cached snapshots, cancellation and a stable continuation cursor. Add `distinctValues` for exact filtered scalar choices with an explicit completeness flag. Preserve a safe issue code across query boundaries so callers can identify inexact grouping without matching an error message.
