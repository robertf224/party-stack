---
"@party-stack/ontology-subscriptions": minor
"@party-stack/workflows": minor
"@party-stack/ontology-backend": minor
"@party-stack/ontology-spec": minor
"@party-stack/ontology": minor
"@party-stack/ontology-storage": minor
"@party-stack/ontology-seed": patch
"@party-stack/ontology-host": minor
"@party-stack/ontology-server": minor
"@party-stack/foundry-ontology": minor
"@party-stack/foundry-client": minor
"@party-stack/ontology-replica": minor
"@party-stack/connect": minor
"@party-stack/salesforce-ontology": minor
"@party-stack/salesforce-client": minor
"@party-stack/build-config": patch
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

Use `provide(module, inputs)` to supply a source module’s imports. Install hosted Connect with `provide(connectModule, { manage, use, useShared, egress, serviceUser, instances, applications })`. Inspect `connectModule.ir` and validate proposed inputs with `checkModuleInputs` before assembly. Use `{ type: "Expression" }` to request an installation policy using the existing expression IR. Its ordinary release includes the credential inventory, credential operations, scheduled renewal, private workflow activity and HTTP callback. Approve HTTPS origins with `Platform.layer(runtimeLayer, { egress: { allow } })`. Replace named egress drivers with concrete HTTPS grants. A custom platform supplies one versioned transport for HTTP and WebSockets. Bind Foundry source imports with `getObject(provide(foundrySources, { https: egressAuthority(url) }), "Source", rid).access`. Remove earlier target source maps. Rebuild preview releases and lockfiles. Personal sign-ins remain separate. Grant an approved service login to a forms backend with `useShared` and `setOAuthAccess`. Use `connectApiKey({ shared: true, … })` and `setApiKeyAccess` for a separately approved service key. The Salesforce adapter can use an opened grant. Its client credentials exchange uses My Domain and omits scopes.

Bundled JavaScript functions, actions and adapters can statically import self-contained WebAssembly libraries. Module identities include their bytes. The trusted Node loader and isolated Worker executor both support these releases. Custom JavaScript loaders should accept a `JavaScriptArtifact` as their source. Plain JavaScript stays a string. The Foundry target rejects Wasm at planning time.

A trusted `OpenedEgress` handle now includes `check`. Recheck the current grant on access to a shared cache. Foundry checks it when joining a warm watcher and delivering buffered updates. A remote replica waits for network reachability before opening a subscription. Local replica handoff remains available while offline.

Declare a JavaScript action directly under `actionTypes`. Use a bare function for edits, or `{ mode, run, runAs, imports }` for transactional state and external effects. Bundled artifacts now export ordinary handlers. Rebuild existing releases and replace `operationHandler` wrappers with functions of `(parameters, ctx)`. Effect actions can use `ctx.waitFor` to wait for a change to an authorized decision within an invocation. An installation must authenticate as its service account. The handler rechecks caller and service grants, accesses only owned component state and can use encrypted values. Seal sensitive inputs with `ontology.encrypt(actionType, parameter, value)` before enqueueing them. A server never needs a plaintext client secret in its release, outbox or receipt. Use `object(owner, name, properties)` inside a module’s `build(inputs, { object })` for linked managed records and `provide` for unresolved implementation bindings.

Declare implementations with `implementation(ontology, { functions, actionTypes })`. Put `workflow(({ parameters, applyAction, waitFor }) => { ... })` directly under the action type name. Import `workflow` and `workflowRun` from `@party-stack/workflows`. The release stores private actions and their activity projection. Rebuild preview releases using the old `actions` or `component` shape before upgrading. Each wake delivers one request. A terminal receipt retires the handle. Use `programAction` to supply a different activity projection or a stream batch receiver. Deployment plans list every binding in `actionTypes`, including programs, JavaScript modes and versioned external implementations.

Export portable HTTP routes with `router`. Mount authenticated views through `@party-stack/ontology-server/http`. Hosted Connect exports `callbackRouter` for its OAuth callback. Use `installations(host)` to review and install published releases under the authenticated request.

Set `outbox.maxConcurrentActions` on a replica to overlap independent actions. The default stays serial. Idempotent action bindings can declare `access: { reads, writes }`. Each entry has an `objectType` and an optional `key` expression over the input parameters. Omitting the key covers the whole type. Owned backends infer these accesses for supported programs. The outbox adds local prediction dependencies. Reads can overlap, and writes wait for earlier readers and writers of the same key. Set `maxConcurrentRequests` on the backend to limit finite requests across callers. The default on `makeOntologyBackend` is six. Use one `requestBudget` to share a transport across multiple backends.

Owned views and workflow waits can share incremental state across equivalent read grants. Each delivery retains its own user, approval and progress.

Use schema types in module imports and exports. An installer can read `module(...).ir`, check field values with `checkModuleInputs`, and inspect a packaged implementation with `releaseInterface`. `s.egressReference()` describes a network import. Set its origin, path, methods and WebSocket permission together at the point that supplies the grant. `egress("https://example.com/api")` grants GET under that path on an approved platform. Durable Object endpoints now accept grants used only by action types.

Open one `makeFoundryAdapter` per connection and authorization scope. Hosted parameterized adapters share activations within that scope. Its dynamic definition and backend factory share a request budget and demand-driven WebSocket. A hosted Connect service can sign WebSocket subprotocols. Use `workerWebSocket()` on Workers. Isolated functions and adapters can use the same scoped message channel as trusted code. Each consumed stream item renews the callback budget. Pending calls, response bodies and open handles remain bounded.

Use `s.ontologyReference()` for a dynamic target and `s.ontologyReference(schema)` for a known one. Replace string targets on reference fields and pass a schema or provider to `createOntology`. In a runtime module, replace `exports: { ontology: "crm" }` with `exports: { crm: s.ontologyReference() }` and select `instantiate(provider, inputs).crm`. Rebuild the application and review the updated module bindings. Existing stored handles keep their concrete ontology and instance IDs.

Issue stored network access in an action with `deriveEgress("slot")` from `@party-stack/ontology-spec/program`. The deployment plan lists issuing actions on each approved destination. Read the handle from the authorized object when binding an adapter. Old slot-only markers cannot be opened. Reapprove those accounts and bind consumers to the new handles. Clearing or replacing a grant retires the old handle even when the same account is approved again. Credential refresh preserves the grant.

Use `createOntology(definition)` or `createOntology(provider, inputs)` in an action to issue an ontology reference. The provider checks input types at authoring time. The host rechecks the stored reference and its grants, and can discover an account-specific schema on first open. Use `egress(url, { handler: { run } })` to handle HTTP requests and WebSocket upgrades directly. The handler receives the request and issuer context. Connect owns signing and renewal. Inbound routes map request fields to ordinary action or function parameters.

Use `once` for a single scheduled or query-triggered delivery. Add `onResult` to save the typed result with a local action. After the external receipt commits, retries only deliver the saved result.

Use `makeSalesforceAdapter` from `@party-stack/salesforce-ontology/connect` to share one connection across metadata discovery and data access. Discovery reuses each sObject describe within a read. The Salesforce client reports failed or incomplete Composite batches. Missing or hidden actions can still be absent.

Regenerate definitions and client code for the updated action IR. Replace `logic` with `program: { kind: "atomic", edits }`. Ordinary actions and durable programs now share the same atomic block. Use `prediction` for distinct client edits, including actions implemented by an adapter. Owned backends never execute a prediction as the authoritative program.

For linked Node deployments, configure separate `publication` and `installation` policies and a credential effect. During planning the CLI calls the registry ontology’s `publish` action with a release digest and graph attachment. Publication verifies and stores the graph without executing it. Publishing alone grants no right to install it. Run `ontology plan`, inspect the plan and pass its digest to `ontology deploy --review`. The CLI and the HTTP installer use the hosting ontology’s `plan` function and `deploy` action. A new release, changed permissions or a different installer require a fresh review.

Connect signs requests, renews credentials and checks socket access in its packaged outbound handler. Ordinary actions no longer receive `ctx.http`.

The workflows package compiles control flow into private module actions. The subscription engine delivers one operation at a time and commits the selected receiver with its edits. Use `continueDelivery(delivery)` in a private lifecycle action to retain the subscription on its owner. Clearing it or deleting the owner retires the delivery. Drain old preview programs before updating and rebuild their releases. The previous graph format cannot resume.

Declare a runtime signature with `module({ imports, exports })`. Supply its named outputs to `provide` and deploy the matching `build({ exports })` package with `for: { deployment }`. Use `moduleReference(signature)` on an object or action parameter and `instantiate(provider, inputs)` in an action to get the named ontology references. Each call shares its inputs and instance ID across the selected outputs. Keep `createOntology` for fixed providers. The application fixes the contracts and grants. A customer package runs in an isolated executor, with access checked against both installations on every use.

A named export can infer the dynamic adapter ID with `{ exports: { crm: adapter({ imports, run }) } }`. Customer packages can include private dependencies and receive separately approved packages through module references. Each installation pins its consumer and checks the full chain on use. Network access must come from declared inputs. Use `egressAccessModule` from `@party-stack/ontology/module` to let reviewers approve and revoke access to a tenant destination.

Retire private instance inputs transactionally when the last stored reference disappears. Copies, moves and rollback preserve live instances. On first open, existing records are matched against the current objects. The storage helper `beforeCommitBatch` groups work across writers in the same transaction.

A deployment graph can export an HTTP router. Locks, graph verification and installation review include the request mappings. A server still mounts the routes explicitly and authenticates each request.

Use `caseWhen` in atomic edits or program bodies. Use `call` for both scalar and streaming signatures. Replace `forEach(selection, { actionType })` with a callback over the selected row. Commands inside it can use that row and earlier results. A private `receive.completed` action can store the final typed output.

An external action provider can declare `receipts: { sourceId, resultRetentionMs }` when the destination enforces idempotency. A lost reply can then be recovered with the original key within the verified window.

Use `execute(document, settings)` for every backend read, including groups and projections. It returns `{ data, coverage? }`. A read retaining complete objects must supply the corresponding row keys and completeness evidence. An adapter may decline a plan before executing it. Delivery acknowledgements belong to the live query that produced them. SDK queries still return the selected data.

Handlers receive the effective `user` and remaining `session` separately. Move function reads from `ctx.ontology.query` to `ctx.query`. Open child ontologies with `ctx.open` and network grants with `ctx.egress.open`. Use `ctx.effect` for Effect operations. Snapshot actions receive only the local query methods. Rebuild handler bundles together with their hosts. Use `env` for named imports and `provide` to bind them, including adapter dependencies. Handlers with explicit transactions and outbound handlers expose the immediate invoker as `ctx.invokedBy`. With `runAs`, `ctx.user` is the authenticated installation account. If an external request succeeds and a later edit conflicts, verify the external outcome before resubmitting.

Supply `egressAuthority(url)` in the platform allowlist and at installation to approve an issuer. A URL or `egress(url)` alone grants direct use only. Use `getObject(provider, type, key).field` for an unmanaged dependency. Handler imports preserve the declared field type. Functions, actions and adapters can import nested values and live accounts under the effective user’s policy. Effect actions can open a network handle with `await ctx.egress.open(ctx.env.api)`. Review `imports` and `properties` in the updated lockfile. Each function and action carries its own `imports` in the release and deployment plan. Replace `node.functionEgress` with `node.functions[name].imports`. Pass the verified module release to `durableObjectProvider(namespace, release)`. When an action runs as a service account, the issuing host resolves selected accounts under that identity.

Pass a listener grant to `yield* serve(ingressAuthority(origin, limits), site)`. A portable router accepts path parameters and explicit NDJSON or WebSocket streams. A trusted server can also mount a `fetch` handler. Supply `workerIngress(request)` to accept Workers sockets. Review and revoke releases with `ingressAccessModule`. The shared types are `HttpMethod`, `WebSocketMessage`, `WebSocketChannel` and `EffectWebSocketChannel`.

Pending action waits now follow committed changes to their own IDs. An earlier blocked action still wakes affected waiters.

Functions and effect actions can read authorized attachments, including ranges, through local and isolated handlers. Effect actions on owned storage can stage a new attachment and link it in a transaction. The store protects uncommitted bytes for the invocation and releases unused files for collection.
