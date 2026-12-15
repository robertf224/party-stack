---
"@party-stack/ontology-backend": minor
"@party-stack/ontology-replica": minor
"@party-stack/ontology-storage": minor
---

Owned backends now fingerprint actions with the portable value codec and continue to recognize existing JSON receipts on retry. This allows offline pin queries with missing-value or date literals. Replicas can share a bounded attachment download pool across pins, report progress, and retire obsolete pin names before restoring demand.

Pin errors now report when the live owner will retry automatically. The owner can observe the attachments retained by a committed pin through `demand.onPinInstalled`. File-backed byte stores can provide `localUri` so the owner can use retained files without reopening their streams.
