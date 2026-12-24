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

Declare an `ontologyReference(editor)` property and register its module with `references: [editing]`. `createOntology(editor)` in an action allocates an ID. The host starts the instance on first open. Read the property through a query and call `replica.ontologies.open(reference, editor)` to get a typed view. Release the view with `cleanup()` or use the scoped Effect API. The host rechecks the readable property and the target's own policy when serving requests and live frames.

Each instance has its own private dependencies. Providers get the enclosing `reference` separately from explicitly selected `params`. Durable Object handlers can use the same declared imports through request-scoped RPC bindings. Call `moduleBindings(module)` to resolve dependencies inside a handler.

Import `connectSchema` from `@party-stack/connect/spec` to compose connection records into an application's schema. Supply authorization and credential handling at the owning backend.

Keep the current query's demand alive in a cached proxy until the live query closes or replaces it. Notify subscribers when an upstream change becomes visible locally, including when the provider only supports version checks.

Save the `address` of an opened reference to register its replica with a device worker. The worker can reopen pinned rows offline and sync them later. If a different readable property leads to the same instance, verify that route online before reusing the account's existing download.

Use `compose({ ontology, imports, fromParent: "Document" })` for an editor that reads fields of the document holding its reference alongside text and presence. Each imported backend enforces its own policy and owns its writes. An owned module with `storage: "memory"` keeps its state only for the lifetime of the host instance. This controls host storage, not what a separate client chooses to pin.
