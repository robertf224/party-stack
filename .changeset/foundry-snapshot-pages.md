---
"@party-stack/foundry-ontology": minor
---

Add `makeFoundryObjectPageReader` to read selected properties one snapshot page at a time. Callers can checkpoint each page with its continuation token and resume without collecting the full object set in memory.
