---
"@party-stack/ontology-replica": patch
"@party-stack/ontology-storage": patch
"@party-stack/sql-ontology-storage": patch
"@party-stack/ontology-server": patch
"@party-stack/ontology": patch
"@party-stack/ontology-devtools": patch
---

A replica's status no longer measures what it stores. Usage is its own request.

Every status computation measured the object cache by reading, decoding and re-encoding every cached row of every object type, and the status is recomputed on each change while something follows it: the system ontology's `Replica` row, a sync indicator, devtools. With ~3k cached objects of ~110 properties that was about a second of work per change on a phone, repeated all through a load.

- **Breaking:** `ReplicaStatus` no longer has `cache` or `capacity`. They are a `ReplicaUsage` (cache bytes by object type, the attachment cache, budgets and platform capacity), measured when asked for: `replica.usage` on a replica, and for the replica a view syncs through, a `replicaUsage()` query function on the system ontology (`ontology.system.queryFunctions.replicaUsage()`), served through the same resource as the `Replica` row. The devtools Storage tab measures when it opens a source and on Refresh.
- Sizes are measured where the rows are stored, without reading or decoding them: `Tables` gains `storedBytes(tables)` (drivers may implement `dataBytes`; SQLite and PostgreSQL sum in the database), and `tableUsage` uses it unless given a custom `size`. Cache budgets (`cache.objects.maxBytes`) measure the same way.
- The `Replica` status row is written from one status computation per change, and skips storage when the row is unchanged.
