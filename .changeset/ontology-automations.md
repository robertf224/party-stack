---
"@party-stack/ontology-automations": minor
"@party-stack/ontology-backend": minor
"@party-stack/ontology-spec": minor
"@party-stack/ontology-storage": minor
"@party-stack/ontology-host": minor
"@party-stack/foundry-ontology": minor
"@party-stack/ontology-replica": minor
"@party-stack/connect": minor
"@party-stack/sql-ontology-storage": patch
"@party-stack/durable-object-runtime": minor
---

Watch timestamp comparisons against `now()` in live queries. Wake at the next possible entry or exit and ignore unusable snapshot cursors outside journal scope when checking replica coverage.

Run query-driven actions on the runtime scheduler. Start with new entries by default and use `includeExisting` to process the initial result. Track due rows and retry identities in Tables, update deadlines in owned transactions, and batch SQL reads, index builds and removal. Connect now schedules credential expiry at the next deadline and offers opt-in proactive OAuth renewal. Its maintenance interval controls storage cleanup only.

Bundle typed `onEnter` rules in a release, infer query keys, and activate on the host with a dedicated service context. Check Foundry compatibility and build disabled monitor drafts locally. Unsupported resources block native deployment.
