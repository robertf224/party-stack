---
"@party-stack/ontology-backend": minor
"@party-stack/ontology-server": minor
"@party-stack/ontology-storage": patch
---

Add `ReadLimits`: how many rows one read may fetch beyond the `offset + limit` it asks for (`maxOverfetchFactor`) and without a limit (`maxUnboundedRows`). A backend declares the limits it holds its reads to as `readLimits`, and servers pass them on to their clients, with `Infinity` sent as `null`. `resolveReadLimits` validates them and `readBudget` gives one read's budget.

Fix a page after a cursor the source cannot apply, such as one on an emoji in Foundry. It could come back empty or short, and marked complete, because rows before the cursor were counted towards it.

Recheck large lists of string and numeric keys with a single membership index per batch, avoiding repeated scans of the key list when a backend returns thousands of objects.
