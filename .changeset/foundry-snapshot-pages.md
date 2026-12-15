---
"@party-stack/foundry-ontology": minor
---

Foundry backends now expose `readSnapshotPage` to read selected properties one page at a time. Callers can save each page with its cursor and resume without collecting the full object set in memory.
