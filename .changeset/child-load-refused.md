---
"@party-stack/ontology-backend": patch
"@party-stack/ontology-replica": patch
---

A child replica fed by deliveries now hears when its parent's load of a subset fails for good, such as a source refusing the user access to the data. The parent reports the failure with that subset's coverage, and the child's readers of the subset fail with it instead of waiting for rows that will not come. The parent no longer ends the delivery stream over one refused subset, so the child's other subsets keep syncing.
