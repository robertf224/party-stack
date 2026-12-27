---
"@party-stack/ontology-automations": minor
"@party-stack/ontology-backend": minor
"@party-stack/connect": minor
"@party-stack/sql-ontology-storage": patch
"@party-stack/durable-object-runtime": patch
---

Run query-driven actions on the runtime scheduler. Start with new entries by default and use `includeExisting` to process the initial result. Track due rows and retry identities in Tables, update deadlines in owned transactions, and batch SQL reads, index builds and removal. Connect now schedules credential expiry at the next deadline and offers opt-in proactive OAuth renewal. Its maintenance interval controls storage cleanup only.
