---
"@party-stack/ontology-replica": patch
---

A delivery that changes a delivery-fed replica's view no longer reads every cached row. It repairs only the region the view adds: rows whose committed value matches an added subset's filter (an indexed query), and rows the inherited or override layer changes. A search that changes the view on every keystroke now pays for the rows it selects, not for the whole cache: in a benchmark with 9,000 cached rows, the repair fell from hundreds of milliseconds to about 2 ms per delivery. Snapshots still check every cached row.
