---
"@party-stack/ontology-replica": patch
"@party-stack/ontology-storage": patch
"@party-stack/sql-ontology-storage": patch
---

A replica's status no longer reads the whole object cache each time it changes.

Every status computation measured the cache by reading, decoding and re-encoding every cached row of every object type, and the status is recomputed on each change while something follows it: the system ontology's `Replica` row, a sync indicator, devtools. With ~3k cached objects of ~110 properties that was about a second of work per change on a phone, repeated all through a load.

- Cache sizes are measured where the rows are stored, without reading or decoding them: `Tables` gains `storedBytes(tables)` (drivers may implement `dataBytes`; SQLite and PostgreSQL sum in the database), and `tableUsage` uses it unless given a custom `size`. Cache budgets (`cache.objects.maxBytes`) measure the same way.
- The `Replica` status row is written from a status that measures nothing, and skips storage when the row is unchanged.
- `status.get` still measures cache usage and capacity for that read. `status.changes` samples them: at most every two seconds (less often when a measurement is slow), with a final emission once changes stop, so a followed status stays current without measuring on every change.
