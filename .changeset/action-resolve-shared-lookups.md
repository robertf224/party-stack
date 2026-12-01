---
"@party-stack/ontology-backend": patch
"@party-stack/ontology-replica": patch
---

Resolving an action's parameter defaults reads each object once, and reads an object the replica already holds without loading it again.

An edit form's defaults each look up the edited object (`lookup` of the object parameter, then one property). Every lookup read it separately, and in a replica each read acquired a demand for that one row, subscribed to it at the source, and waited for a sync. A form of ~110 parameters did that ~110 times for the same row, which took seconds on a phone.

- `resolveReadActionParameters` reads each looked-up object and each related subset once per resolution, so every default sees the same moment. Executing an action still reads through its transaction, so a step sees the writes of the steps before it.
- A replica resolves from rows its current coverage already proves (`readCovered`: the same proof a sync accepts, fresh proofs only, checked in the transaction that reads the rows) without acquiring a demand. Objects it does not hold, or holds stale, still take a demand and a sync, once per object.
