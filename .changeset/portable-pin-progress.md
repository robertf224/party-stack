---
"@party-stack/ontology-backend": minor
"@party-stack/ontology-replica": minor
---

Owned backends now fingerprint actions with the portable value codec and continue to recognize existing JSON receipts on retry. This allows offline pin queries with missing-value or date literals. Replicas can share a bounded attachment download pool across pins, report progress, and retire obsolete pin names before restoring demand.
