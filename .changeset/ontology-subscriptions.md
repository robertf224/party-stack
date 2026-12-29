---
"@party-stack/ontology-subscriptions": minor
"@party-stack/workflows": minor
"@party-stack/ontology-backend": minor
"@party-stack/ontology-spec": minor
"@party-stack/ontology": minor
"@party-stack/ontology-storage": minor
"@party-stack/ontology-host": minor
"@party-stack/ontology-server": minor
"@party-stack/foundry-ontology": minor
"@party-stack/ontology-replica": minor
"@party-stack/connect": minor
"@party-stack/sql-ontology-storage": patch
"@party-stack/runtime": minor
"@party-stack/durable-object-runtime": minor
---

Use `onEnter(query, { actionType })` or `onSchedule({ every: { minutes: 10 } }, { actionType })` to define a subscription. Issue the handle with `subscribe` inside an action, or install the object through a module’s `objects`. A new query starts quietly unless you pass `includeExisting: true` to `onEnter`. Use `onChange` for updates to a matching projection or `onExit` for departing keys. Declare subscription parameters with `s.subscriptionDefinition()` and store issued handles in `s.subscription()` properties. Each handle runs as its creator. Removing its owner retires the work. Configure `makeHost({ installation: { authenticate, authorize } })` and pass `{ credential }` to both planning and deployment. Declare managed objects on an implementation and declare `user` on the ontology. Use `user()` in queries and actions. A scalar ID lets policy name a caller. An object reference additionally requires a live account in the owning ontology. Session fields are optional for background work. Set `lifecycle` on an object type to select its create, update and delete actions explicitly.

Share incremental query operators, grant dependencies and clock deadlines across live views and subscriptions. Persist group accumulators, order statistics, correlated windows and join membership in Tables alongside subscription deliveries and workflow checkpoints. On wake, read changed keys and rows crossing a clock boundary. Owned and local replica live queries retain their windows, aggregates and child relationships across supported time comparisons. Pull-through reads still acquire fresh coverage at each boundary. Rebuild from a snapshot when a source loses its change history. Actions implemented as workflows can sleep, wait for query results and resume after eviction. Use `call` to checkpoint a function result. A waking function runs as its creator with the deployed egress grants and current access to connection records. A change to its network destination or allowed paths stops a pending call before it sends anything. An unconfirmed external call stops the run for review. The host upgrades existing runs into a private workflow module. A single indexed queue handles timers, changed waits and expired leases. Use `applyAction` in workflow builders. A run owns its next wake through a subscription. Equivalent waits share reads within the same authority and identity. Compose `workflowActivity(app)` with the application to expose each requester’s own run summaries.

Single-source grouped live queries now receive committed results by default. These answers confer no row coverage. Set `checkpoint: true` to retain a bounded offline answer for exact non-temporal groups. Use `readFrom: "replica"` to acquire inputs and include predictions. Local replicas can checkpoint incremental group and join operators. SQLite indexes list membership and the Node runtime reuses prepared statements.

Maintain joins across named replicas and across composed backends. Each source applies its own permissions and read limits. Adapter notifications supply identities only. Providers without change keys still use a complete authorized read.

Compose the Foundry directory from `@party-stack/foundry-ontology/admin`. The `/automate` subpath exposes native monitors and can create disabled drafts through the selected connection. Declare an installation in another ontology with `objects: [{ ontology, values }]`. The Automate adapter can discover the target action through the current connection. Native monitor publication remains unsupported.

Use `storage.inTransaction` to join an active owned write on the same store. A joined failure aborts the entire write. Declare write intent with `get(type, key, { forUpdate: true })`. Index backfills release each object type's locks before starting the next.

Pin trusted action providers with `{ external, version }`. Wrap them with `actionProvider` and include them in the host’s `providers`. A local `mutate` joins the authority's receipt and journal transaction. A provider `run` executes after authorization, outside a database transaction, and owns its retry semantics. The optional cleanup returned by a mutation runs after a fresh commit and never on receipt replay. Use durable subscriptions for required delivery.

Connect installs a versioned inventory in the existing credential namespace. Disconnect and forget actions now use owned receipts. If remote revocation fails, retry the same invocation ID to confirm local removal. Import connection lifecycle types from `@party-stack/ontology-backend` or the existing Connect exports.

Install hosted Connect with `connectModule(options)`. Call module factories with their inputs and reserve `provide` for unresolved implementation bindings. Supply one `providers` list to the host. Use `egress()` for a typed network requirement, pass the provider’s public `binding` at assembly, and import it in the handler that uses it. Adapters use the same `{ imports: { service } }` form. This replaces separate author-written lists of egress names. `connectModule(options).providers(...)` now returns a list for the host’s `providers` setting. Pass `allow: ["destination"]` to grant an approved service on a saved account or `allow: []` to revoke access. Declare account egress once in the module. Device and hosted deployments now use the same subscription and workflow machinery. Manage public client registrations in releases, isolate personal accounts and renew credentials with a temporal subscription and a workflow. Credentials stay in the encrypted inventory. Link managed objects in the `objects(object)` builder. Deployment orders them by their references. Composed owned modules can evolve separate schema histories in one transactional authority. Unknown values now preserve undefined query literals and temporal values across generated schemas and JSON.

Bind a row-scoped egress provider to an owned backend with `OwnedEgressProvider.bind`. Hosted Connect can issue per-account HTTP and WebSocket grants backed by the installed inventory. Each request still needs a visible grant and a matching origin. Replacing a login clears approvals.

Import workflows and workflowRun from @party-stack/workflows. The library uses the public component and program APIs. Use `workflows().action` as the `component` of an action with a typed `run` builder. Each release contains a private implementation and delivery callbacks. The host accepts independently authored components with the same transaction, recovery and projection rules. Deployment plans list `deferredActions`. A stream can deliver validated batches to a private component action. Use `Scheduler.waitUntil` after a durable claim to keep the wake alive while later deadlines proceed. Explicit clears now remove optional fields from committed and predicted objects.

Export portable HTTP routes with `router`. Mount authenticated views through `@party-stack/ontology-server/http`. Hosted Connect exports `http` for its OAuth callback. Use `installations(host)` to review and install published releases under the authenticated request.
