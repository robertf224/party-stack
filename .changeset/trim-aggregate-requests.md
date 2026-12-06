---
"@party-stack/ontology-storage": patch
"@party-stack/foundry-ontology": patch
---

Leaner pushed-down aggregate requests. An ordered comparison against a literal guards its field against missing and null values only on the side a missing value could satisfy (`field < v`, `field <= v`), since storage orders them below every value; `field >= v` no longer carries a redundant presence check. Foundry aggregations reuse the query's own row count to drop empty interval buckets instead of always adding a second count.
