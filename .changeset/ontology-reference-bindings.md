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
"@party-stack/foundry-ontology": patch
"@party-stack/salesforce-ontology": patch
---

Declare an `ontologyReference(editor)` property and supply its module with `provide(workspace, { editor: editing })`. `createOntology(editor)` in an action allocates an ID. The host starts the instance on first open. Read the property through a query and call `replica.open(reference)` to get a typed view. Release the view with `cleanup()` or use the scoped Effect API. The host rechecks the readable property and the target's own policy when serving requests and live frames.

Fixed imports are private ontology references on the module's execution context. Use `const { context, env, open } = yield* moduleInvocation(module)` followed by `yield* open(env.catalog)`. Authenticated fields stay in `context`. Stored references must come from a readable property. Durable Object handlers receive private imports through request-scoped RPC capabilities checked against their release manifest.

Client replicas include a string `context.user` in explicitly partitioned cache keys. Before upgrading clients that shared a partition across users, drain queued work under its original account. New keys do not move old outboxes.

Import `connectSchema` from `@party-stack/connect/spec` to compose connection records into an application's schema. Supply authorization and credential handling at the owning backend.

Keep the current query's demand alive in a cached proxy until the live query closes or replaces it. Notify subscribers when an upstream change becomes visible locally, including when the provider only supports version checks.

Save the `address` of an opened reference to register its replica with a device worker. The worker can reopen pinned rows offline and sync them later. If a different readable property leads to the same instance, verify that route online before reusing the account's existing download.

Use `referenceSource(document)` to supply a read-only import containing selected fields of the row holding an editor reference. Combine it with text and presence using `compose`. Each backend owns its writes. An owned module with `storage: "memory"` keeps its state for the lifetime of the host instance and supports watches without a replay journal. Choose client pins separately. Owned backends can also opt into this history mode at creation with `history: { maxCommits: 0 }`.

An action that creates an object from matching parameters can pass the whole parameter record to `createObject`.

Compile typed queries, conditional fields and attachment selections correctly when the application and SDK bundle separate copies of the query builder. Conditional selections follow named fields in the compiled document.
