---
"@party-stack/ontology-host": minor
"@party-stack/ontology-seed": minor
"@party-stack/ontology-devtools": minor
"@party-stack/foundry-ontology": minor
"@party-stack/salesforce-ontology": minor
"@party-stack/connect": minor
"@party-stack/runtime": minor
"@party-stack/web-runtime": minor
"@party-stack/expo-runtime": minor
"@party-stack/node-runtime": minor
"@party-stack/ontology-react": minor
"@party-stack/ontology-spec": minor
"@party-stack/ontology-storage": minor
"@party-stack/ontology": minor
"@party-stack/ontology-backend": minor
"@party-stack/ontology-replica": minor
"@party-stack/ontology-server": minor
"@party-stack/sql-ontology-storage": minor
"@party-stack/durable-object-runtime": minor
---

Use `Platform` and `PlatformLayer` in place of `Runtimes` and `RuntimesLayer`. A platform acquires a scoped `Runtime` for each partition. Use `webPlatform`, `expoPlatform`, `nodePlatform`, or `postgresPlatform` and pass the layer as `platform` to SDK clients, React providers, worker startup and CLI pull. In tests, use `asPlatformLayer`.

Compose modules with `imports`, `exports` and `provide`. Use `share` to share a named instance within one deployment, or `cachedProxy` for an upstream-backed read cache. Declare semantic dependency versions and assemble the complete graph before deployment. `ontology build` records exact dependency choices in `ontology.lock` for assembled applications. Use `--frozen-lockfile` in CI and `--update-lockfile` to record intentional changes.

Use `makeHost` from `@party-stack/ontology-host` to deploy the graph. Use `adapter(contract, name)` and install a driver under that name in `makeHost({ adapters })`. Preview with `host.plan(name, graph)` and deploy a reviewed plan with `host.deploy(plan)`. Use `proxy` for forwarding, `cachedProxy` for upstream-confirmed writes, or `replica` for private intermediate synchronization. The deployment pins each provider version. Call `host.bind(name, contract)` once and `binding.get(verifiedContext)` per session. Authenticate at the server and apply ontology policies for access control. A deployment and its stored references identify the authority. The verified account scopes local storage. Rename the owned loader's `ModuleBindings.imports` to `FunctionResolvers.externalFunctions`.

The remote target for a managed replica is now `UpstreamAddress` in the host package. Move local replica ownership from `makeOntologyServer` and `makeReplicaRegistry` to `makeReplicaHost({ scope, resolve, idleRetentionMs })`. Preserve account scope and partition names. Call `get`, `partitions`, `syncOnce`, `invalidate` and `forget` on the host. For a trusted device port use `resolve: replicaResolver(replicas, { dangerouslyAllowInternalAccess: true })`. For a public endpoint pass a verified session to the binding in `makeOntologyServer({ bind })`. Keep `routes` only for mapping multiple addresses. A raw route's `open` runs in the request scope. Move shared resources to the host or `makeInstancePool`.

Use `@party-stack/sql-ontology-storage/postgres-tenancy` for per-owner PostgreSQL schemas and pools. Use `@party-stack/durable-object-runtime/hosting` to dispatch a versioned leaf to one Durable Object per partition. Configure the caller and object with Workers RPC abort signal support.

Module functions receive `(parameters, { context, env, ontology, parentObject })`. Bind `parentObject(self)` for the single referring object or `self` for the authorized parent ontology. The handler's `parentObject` metadata grants no access itself. Use `ontology.query` and `ontology.open`, or their Effect equivalents, inside the function scope. The CLI bundles inline functions on nested static imports. Low-level adapters that used `moduleInvocation` can use `providerEnvironment` from `@party-stack/ontology-host/projection`.

Reuse a fixed binding in a `provide` callback to share one instance within its enclosing scope. A plain map instantiates each slot separately. Rebuild preview graphs using named shares or the old shared layout. Move named state to its new fixed binding path before switching.

Bind storage with `owned(module, { storage: isolated() })`, `pooled()` or `memory()`. PostgreSQL gives referenced isolated workspaces their own schemas. Provision any new owner and migrate existing preview data before switching. Pooled siblings can reuse native PostgreSQL and SQLite tables and indexes while retaining independent row keys and migration state. Use the unique partition prefix for external bytes and alarms.

Move single-contract declarations from `defineModule` to `implementOntology`. Declare fixed destinations on each function or adapter with `imports: { directory: egress("https://directory.example/api") }`. Approve the permitted origins, paths and methods with `Platform.layer(runtimeLayer, { egress: { allow } })`. Use `egressReference(name)` for a connection property and the Connect module from `@party-stack/connect/server` for saved credentials. Remove function-level property grants. All trusted handlers with the same view can use its readable connection properties. Review policies and projections before upgrading, then rebuild preview releases and locks. Open a handle with `ontology.egress.open` in a trusted function. Enable `webSocket: true` explicitly for scoped text and binary messages. Deploy the hosting Worker and Durable Object together.

Use `implementOntology(ontology, { actionTypes })` to give an action a private implementation. It receives parameters and a read-only view of the authorized transaction and returns `{ edits, result? }`. The owner validates and commits those edits together with the invocation receipt. Replicas predict with the portable program available through metadata and reconcile the authoritative edits on acknowledgement. Isolated workers release unread response bodies when their invocation ends.

Use `implementOntology(ontology, { ... })` to implement a single contract. Use `module({ imports, build })` with `provide` to assemble named exports. Import versions are now declared as `{ ontology, range }`. Pass providers directly to `compose` for independent authorities. To share one transaction, journal and receipt store, wrap a composition of unplaced local implementations in `owned`. Apply storage layout, migrations and projections to the resulting authority.
