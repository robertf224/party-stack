---
"@party-stack/ontology": minor
"@party-stack/ontology-spec": minor
"@party-stack/ontology-backend": minor
"@party-stack/ontology-replica": minor
"@party-stack/ontology-server": minor
"@party-stack/ontology-storage": minor
"@party-stack/durable-object-runtime": minor
"@party-stack/foundry-ontology": minor
---

Rename `attachments.source` to `attachments.open`. Stream a range with `replica.attachments.open(slice(file, { offset, length }))` or materialize it with `attachments.blob`. Replicas persist completed ranges and fetch missing bytes through RPC from R2 and Foundry media properties. Image and MP4 metadata reads reuse cached headers. Deploy the updated server before requesting ranges over RPC.

The schema builder for a closed set of strings is now `oneOf(["open", "done"])`. The existing string constraint encoding and comparison order are unchanged.
