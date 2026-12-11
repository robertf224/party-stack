---
"@party-stack/ontology-storage": minor
"@party-stack/sql-ontology-storage": patch
---

A SQL query whose order is native but whose filter is not (a field without an index, say) no longer reads every row of its table. The store returns ordered batches under a `LIMIT`, and the tables layer filters them, reading on only while the window is short. A driver signals this with the new `DriverQueryResult.orderedBatch`; without it, an incomplete result still holds every candidate. On a device with a large cache, a 100-row window filtered on an unindexed field went from about 11 s to about 200 ms.
