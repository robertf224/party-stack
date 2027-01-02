---
"@party-stack/ontology-spec": minor
"@party-stack/ontology-storage": minor
"@party-stack/ontology-backend": minor
"@party-stack/ontology-host": minor
"@party-stack/durable-object-runtime": minor
"@party-stack/ontology-replica": minor
"@party-stack/ontology-server": minor
"@party-stack/ontology": minor
"@party-stack/ontology-react": minor
"@party-stack/connect": minor
"@party-stack/ontology-seed": patch
"@party-stack/ontology-devtools": patch
"@party-stack/foundry-ontology": minor
"@party-stack/salesforce-ontology": patch
---

Declare an `ontologyReference(editor)` property and supply its module with `provide(workspace, { editor: editing })`. `createOntology(editor)` in an action allocates an ID. The host starts the instance on first open. Read the property through a query and call `replica.open(reference)` to get a typed view. Release the view with `cleanup()` or use the scoped Effect API. The host rechecks the readable property and the target's own policy when serving requests and live frames.

A module function receives private imports in `env`. Call `await ontology.open(env.catalog)` in a Promise function or `yield* ontology.open(env.catalog)` in Effect. Stored references require a readable property. Durable Object handlers receive imports through request-scoped RPC capabilities checked against the release manifest.

Replace `context.partition` with one deployment per independent root or an ontology reference per instance. Migrate existing partitioned data explicitly before cutover. Supply `user` as the stable verified account key. Regenerate pulled Foundry definitions and update uses of `context.userId`. Device replicas no longer read the definition to choose their storage owner. The registry can reopen an exact legacy single-account selector. Drain or migrate shared and ambiguous outboxes under the old binding first. A changed authorization invalidates previously cached rows without discarding the same account's pending work.

Import `connectSchema` from `@party-stack/connect/spec` to compose connection records into an application's schema. Supply authorization and credential handling at the owning backend.

Keep the current query's demand alive in a cached proxy until the live query closes or replaces it. Notify subscribers when an upstream change becomes visible locally, including when the provider only supports version checks.

Save the `address` of an opened reference to register its replica with a device worker. The worker can reopen pinned rows offline and sync them later. If a different readable property leads to the same instance, verify that route online before reusing the account's existing download.

Use `provide(workspace, ({ self }) => …)` to bind a child import to the enclosing workspace. Supply `parentObject(self)` for a read-only view of just the object holding the reference. The receiving import selects the fields. Handler metadata exposes the referring object type and key or `null` at the root. Use `projected` to narrow a definition, binding or authorized application view. Combine it with text and presence using `compose`. Each backend owns its writes. An owned module with `storage: memory()` keeps its state for the lifetime of the host instance and supports watches without a replay journal. Choose client pins separately. Owned backends can also opt into this history mode at creation with `history: { maxCommits: 0 }`.

An action that creates an object from matching parameters can pass the whole parameter record to `createObject`.

Compile typed queries, conditional fields and attachment selections correctly when the application and SDK bundle separate copies of the query builder. Conditional selections follow named fields in the compiled document.

Use `Platform.layer(runtime, { executor: workerExecutor({ loader, compatibilityDate }) })`
to run packaged JavaScript in fresh Dynamic Workers. The executor disables
ambient networking and scopes host calls to the current invocation. Keep
building TypeScript releases in a trusted build environment. Deployment still
controls which imports, policies and external drivers a release can use.

Use `stream(item)` for function results. Effect clients get an Effect Stream and
Promise clients get an AsyncIterable. Scoped cancellation extends through RPC,
Dynamic Workers and Foundry streaming execution. Functions open a fresh
authorized snapshot on each read and can do remote work without holding a
storage transaction. Group related backend reads with `reader.snapshot`.
