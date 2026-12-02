---
"@party-stack/ontology-backend": patch
---

A provider can answer a windowed subset from a looser filter than the request's, one its source
can apply: it returns that filter's first rows in the request's order and sets `scannedThrough`
to the last row it read. `makeOntologyBackend` then asks again from that row, twice as many rows
each time, until the request's own filter has matched its whole window or the source runs out,
so every consumer of the backend gets a complete window. The Foundry adapter uses it for `like`
prefixes, which Foundry can only match by word.
