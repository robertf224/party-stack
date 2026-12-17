---
"@party-stack/ontology-backend": minor
"@party-stack/ontology-replica": minor
"@party-stack/ontology-storage": minor
"@party-stack/ontology": minor
---

Owned backends now fingerprint actions with the portable value codec and continue to recognize existing JSON receipts on retry. This allows offline pin queries with missing-value or date literals. Stop earlier versions before starting this one on the same storage. During an overlapping deployment or rollback, an older server can reject a retry of an already committed action with `Conflict` because it cannot read the new fingerprint. It does not apply the action again.

Pins and foreground attachment reads now share one transfer per file. Rows, pins and actions can refer to a file during a download. Unfinished uploads stay protected, and a pin becomes ready only once its bytes are stored. Cancelling a read that is waiting for another transfer takes effect immediately.

File transfers take the owning replica's load slots (`demand.maxConcurrentLoads`) alongside its background fetches, leaving one for reads when the limit exceeds one. A refresh skips unchanged attachment references.

`ontology.pins(descriptor).subscribe({ inputs, countResults, onProgress, onInstalled })` observes one download until the returned function is called, starting from the counts of a download already under way or restored. Where the view's own replica owns the downloads, `countResults` and `onInstalled` (with a `localUri` lookup for retained files) run there. Elsewhere, `onProgress` reports the counts the owner saves with each download, as `PinRecord.progress`, about once a second. Effect code on the owner uses `replica.demand.pins.observe(id, observer)`.

The owner saves the installed file list with its byte roots, so a late subscriber sees the last committed files during a refresh, even after restarting. Older downloads without a saved file list first report their files on a successful refresh. Coalesced progress reaches observers even when the next transfer stalls.

`definePin` takes a positive safe integer `version`. Saving one removes the name's downloads with lower versions, unversioned ones included, and a lower version is ignored while it exists. The owner applies the same rule to saved downloads before resuming them. Unversioned downloads keep their IDs.

The system ontology's `Pin` type gains `version` and `progress`. An owner upgrades its saved downloads in place by atomically replacing the previous schema signature when it opens, and a saved view of them reloads. An earlier release cannot open that storage afterwards.

Pin errors now report when the live owner will retry automatically. File-backed byte stores can provide `localUri` so the owner can use retained files without reopening their streams.
