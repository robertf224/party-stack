---
"@party-stack/foundry-ontology": minor
---

Foundry backends now implement `FoundrySnapshotReader`. Its `readSnapshotPage` reads selected properties one page at a time, so a large download doesn't have to fit in memory. Save each page's rows with its `nextCursor` to resume after a restart. The cursor is opaque text that continues only the query and source it came from. Decoding objects is also faster, because the codec no longer builds a schema for every property.
