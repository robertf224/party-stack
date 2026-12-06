---
"@party-stack/foundry-ontology": patch
---

Read objects and aggregates through Foundry's object-set endpoints (`objectSets/loadObjects` and `objectSets/aggregate`) instead of the per-type `search` and `aggregate` endpoints. Requests send the same filter as a filtered base object set, so results are unchanged; object sets also compose search-arounds, set operations and derived properties.
