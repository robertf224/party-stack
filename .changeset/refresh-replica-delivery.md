---
"@party-stack/ontology-backend": patch
"@party-stack/ontology-replica": minor
"@party-stack/ontology-storage": patch
---

Let replica workers yield between reads and replace unpublished selections when a newer view arrives. Avoid redundant coverage scans, row reads and attachment updates when installing a new view.
