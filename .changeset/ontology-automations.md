---
"@party-stack/ontology-automations": minor
"@party-stack/ontology-backend": minor
"@party-stack/ontology-spec": minor
"@party-stack/ontology": minor
"@party-stack/ontology-storage": minor
"@party-stack/ontology-host": minor
"@party-stack/foundry-ontology": minor
"@party-stack/ontology-replica": minor
"@party-stack/connect": minor
"@party-stack/sql-ontology-storage": patch
"@party-stack/runtime": patch
"@party-stack/durable-object-runtime": minor
---

Watch timestamp comparisons against `now()` in live queries. Wake at the next possible entry or exit and ignore unusable snapshot cursors outside journal scope when checking replica coverage.

Run query-driven actions on the runtime scheduler. Start with new entries by default and use `includeExisting` to process the initial result. Track due rows and retry identities in Tables, update deadlines in owned transactions, and batch SQL reads, index builds and removal. Connect now schedules credential expiry at the next deadline and offers opt-in proactive OAuth renewal. Its maintenance interval controls storage cleanup only.

Bundle typed `onEnter` rules in a release, infer query keys, and activate on the host under a pinned execution account with freshly resolved permissions. Check Foundry compatibility and build disabled monitor drafts locally. Unsupported resources block native deployment.

Choose approved rules dynamically with `fromCatalog(query)`. Save a portable `automationBuilder(ontology).onEnter(...)` definition through ordinary actions and use policy to control publication. Host plans identify catalog delegations. Rule edits replace pending deliveries, and restarts preserve them. Policy-dependent notifications include grant changes without waking on unrelated policy roots.

Use `onEnter(query, { action, concurrency })` for independent deliveries. Keep separate receipts and backoff for each entry. Remote workers can set `resultRetentionMs` to bound replays. Without a safe receipt window, an ambiguous dispatch stops as `uncertain`. Inspect a saved rule's occurrence with `delivery(id, key)`.

Implement actions with a typed workflow. Validate portable programs during packaging, accept runs in the action transaction and resume from checkpoints after eviction. A workflow can invoke actions, sleep for a duration or until an instant, wait on queries and process a stable selection by key. Foreground calls and automation submissions use the same action and receipt. Query and replicate the read-only WorkflowRun ontology as the requester or execution account.

Workflow execution now uses the same temporal automations as other scheduled work. Import the workflow helpers and dashboard contract from `@party-stack/ontology-automations`. The host issues a fresh policy projection for the installation account. Scheduler dispatch uses the registered context and keeps caller permissions out of later wakes.

Use `storage.inTransaction` for a second owned ontology participating in an active write on the same store. A joined failure aborts the entire write. Declare write intent with `get(type, key, { forUpdate: true })` on the trusted transaction. Automatic index backfills release each object type's locks before starting the next.
