---
"@party-stack/ontology-replica": minor
"@party-stack/ontology-backend": minor
"@party-stack/ontology-server": minor
"@party-stack/ontology": minor
---

An action can set its own timeout with `timeoutMs`, overriding the outbox's `outbox.timeoutMs`, for actions known to take long. Pass it in `outbox.enqueue` requests or as an action option. It is saved with the action, so it survives restarts and travels to the parent replica that sends it. Without one, the default grows by about 10 seconds per megabyte of attachment bytes the action still has to upload.

`outbox.remove` and `outbox.retry` no longer take `allowUnknownOutcome`. An action whose last send may have committed can now be retried or removed directly; only an action being sent or awaiting confirmation is refused. Removing one rereads what it could have changed. An app can tell the case from `lastError.actionOutcome === "unknown"` and confirm with the user first. `OntologyOutboxEntry.retryRequiresAcknowledgement` is removed.

A child replica now sends newly staged attachment bytes to its parent before its first submit, instead of submitting, being turned away for missing bytes, and sending them then. Bytes already handed over are not resent on forwarding retries. If the parent no longer has them, the child still sends them again.
