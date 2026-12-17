---
"@party-stack/ontology-backend": minor
"@party-stack/connect": minor
"@party-stack/ontology-replica": patch
"@party-stack/foundry-ontology": patch
"@party-stack/salesforce-ontology": patch
---

Owned backends always register GC with the runtime scheduler. Remove `maintenance: false` and the Alchemy factory's `gc: false`. Start the scheduler once per host after installing sources. A dedicated runtime can leave its scheduler unstarted for manual collection via `backend.collectGarbage()`.

Connect storage uses the same scheduler. The separate `startMaintenance` option on Connect controls credential expiry only. Close the previous scope before reopening a backend in the same runtime namespace.
