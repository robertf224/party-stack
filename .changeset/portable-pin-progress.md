---
"@party-stack/ontology-backend": minor
"@party-stack/ontology-replica": minor
"@party-stack/ontology-storage": minor
---

Owned backends now fingerprint actions with the portable value codec and continue to recognize existing JSON receipts on retry. This allows offline pin queries with missing-value or date literals. Stop earlier versions before starting this one on the same storage. During an overlapping deployment or rollback, an older server can reject a retry of an already committed action with `Conflict` because it cannot read the new fingerprint. It does not apply the action again.

Pins and foreground attachment reads now share one transfer per file. Rows, pins and actions can refer to a file during a download. Unfinished uploads stay protected, and a pin becomes ready only once its bytes are stored. Cancelling a read that is waiting for another transfer takes effect immediately.

The owning replica has new `demand.pins` options. `attachmentConcurrency` limits file downloads across pins, `onProgress` and `countResults` report progress, `onInstalled` reports the files a committed pin retains, and `retirePrefix` removes obsolete pin names before restoring demand. A refresh skips unchanged attachment references and only reports changes in counts or files.

Pin errors now report when the live owner will retry automatically. File-backed byte stores can provide `localUri` so the owner can use retained files without reopening their streams.
