---
"@party-stack/foundry-ontology": minor
"@party-stack/ontology-spec": minor
"@party-stack/ontology-backend": minor
"@party-stack/ontology-storage": minor
"@party-stack/ontology-replica": minor
"@party-stack/salesforce-ontology": patch
---

Search action metadata through `ontology.query()` while a pin downloads the catalog. Ordered, limited Foundry queries selecting IDs and names skip logic and OMS enrichment. Use `contains` on `inputObjectTypes`, `createdObjectTypes`, `updatedObjectTypes` and `deletedObjectTypes` to filter by object type before limiting results. Local and Salesforce metadata expose the same fields. Live action searches can append the name tie-breaker to display name ordering.

Backend authors can implement `loadProjection` for direct, finite projections. Only complete object reads supply replica coverage.

On a backend-owning replica, opt in with `demand.canLoadWindowIndependently` to let a cold ordered window load alongside a broader download. Approve only requests the source can bound, including headroom and any cursor extension. Existing scheduling remains the default.
