---
"@party-stack/ontology": minor
"@party-stack/ontology-backend": minor
"@party-stack/ontology-replica": minor
"@party-stack/ontology-server": minor
"@party-stack/ontology-storage": minor
"@party-stack/durable-object-runtime": minor
"@party-stack/foundry-ontology": minor
---

Request a byte range with `replica.attachments.source(file, { range: { offset, length } })`. Reuse complete local files for slices and forward cold reads through the ontology RPC to R2 and Foundry media properties. Partial downloads stay out of the complete file cache. Deploy the updated server before requesting ranges over RPC.
