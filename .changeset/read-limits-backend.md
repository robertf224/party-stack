---
"@party-stack/ontology-backend": minor
"@party-stack/ontology-server": minor
"@party-stack/ontology-storage": minor
"@party-stack/ontology-replica": minor
---

Add `ReadLimits`: how many rows one read may fetch beyond the `offset + limit` it asks for (`maxOverfetchFactor`) and without a limit (`maxUnboundedRows`). A backend declares the limits it holds its reads to as `readLimits`, and each side of an RPC plans independently. Limits stay out of discovery and request payloads. `resolveReadLimits` validates them and `readBudget` gives one read's budget.

Fix a page after a cursor the source cannot apply, such as one on an emoji in Foundry. It could come back empty or short, and marked complete, because rows before the cursor were counted towards it.

Keep a growing window's spare rows and candidate pages within the original allowance, and check each new page only once. Apply the same limits to native live queries, one-time reads, and replica demand across RPC. A view can narrow its direct adapter’s budget.
