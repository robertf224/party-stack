---
"@party-stack/foundry-ontology": patch
"@party-stack/ontology-storage": patch
---

Load an ordered, limited subset from Foundry as only its window. Since the move to
Effect-native replicas the adapter sent Foundry the filter alone, so a list of 100 rows
fetched every object its filter matched. It now asks for the first rows in order and proves
them with a second, filter-only request for the rows at or before the last one
(`throughCursor`, new in `@party-stack/ontology-storage`), so the result does not depend on
how Foundry places missing values or collates strings. A leading order field that may be
missing is read as two filtered segments. An order whose window cannot be proven, a property
Foundry cannot sort, a filter Foundry answers with a superset, and a cursor all fall back to
the full load. A range comparison's guard against `null` no longer makes its filter a superset.
