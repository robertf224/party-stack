---
"@party-stack/ontology-backend": minor
"@party-stack/ontology-replica": minor
"@party-stack/ontology-server": minor
"@party-stack/ontology": minor
"@party-stack/ontology-tanstack-db": minor
"@party-stack/ontology-seed": minor
"@party-stack/better-auth": minor
"@party-stack/ontology-react": minor
"@party-stack/ontology-devtools": minor
"@party-stack/ontology-storage": minor
"@party-stack/sql-ontology-storage": minor
"@party-stack/indexeddb-ontology-storage": minor
"@party-stack/web-runtime": minor
"@party-stack/ontology-spec": minor
"@party-stack/connect": minor
"@party-stack/duckdb-ontology": minor
"@party-stack/foundry-ontology": minor
"@party-stack/salesforce-ontology": minor
---

SQL indexes now use native numeric and boolean values for both required and optional object properties. Older installations switch comparison keys transactionally.

Replace `o` with the named IR unions, including `Type` and `Expression`. The schema entry exports `objectType`, `actionType`, `functionSignature` and `oneOf`. Object types pair `primaryKey` with `properties`, and `linkTypes` stays at the top level. Programs compile typed create, update and delete steps. Declare a keyed `types` map and use scoped `reference("Status")`. Opt into nominal typing with `namedType(string(), { nominal: true })` and validate inputs with `checkType` from the spec Effect entry. Regenerate consumers and rebuild releases. The serialized `ref` tag is now `reference`. Use a bare value type or `{ type, ...metadata }` in fields and parameters. Use `compileUpgradePlan` and `plan.migrateObject` for migration previews. Translate whole queries with `translateQuery` and follow renames with `translateObjectType`. Ordered and membership indexes store expressions. For list length, use `ordered("Task", t => [length(t.tags)])`. SQLite uses JSON list columns and PostgreSQL uses array cardinality where lossless. The CLI and Node `bundleModule` build typed inline handlers or imported functions from trusted source modules.

Use `schema.ontology` and `typeof ir.Type` in place of recursive IR inference. The pull command emits IR and companion TypeScript declarations. Use `--include-ids` to retain stable provider identities. Regenerate existing definitions and SDK factories.

Author an ontology, ordered migrations, indexes and functions with `module`. Use `generateMigration` with object projections and action parameter mappings. Preview a source query with `previewMigration`. The new `@party-stack/ontology/module` entry exports `buildModule`, `compileUpgradePlan` and `deploy`. CLI commands include `ontology build`, `ontology migrate generate` and `ontology deploy`. Local SQLite targets and an opt-in, trusted JavaScript loader live under `@party-stack/ontology/module/node`. A release pins each bundled export or host import. Existing unversioned definitions remain valid.

Use `projectFields("id", { name: "displayName" })` in place of `LensOp` move and select lists. A lens is a struct expression with disjoint input paths. Omit the lens for an identity view in Better Auth and Foundry user integrations. Action parameters accept stable `id` values. Use `cast(expression, "integer")` for strict signed 32-bit conversion. Exact scalar casts can run in SQLite and PostgreSQL.

Rename the SDK view from `LiveOntology` to `OntologyReplica`. Use `createOntologyReplica` for promises or `makeOntologyReplica` in an Effect scope. A scoped replica exposes Effect operations and a shared Promise `view`. Use `makeOntologyView` for just the scoped Promise interface, or `view.effect` for the same operations as Effects. Action `enqueue` returns after local persistence. Rename `createOntologyClient` to `createOntologyServerClient` for a shared transport. Its `ontology(name)` now returns an `OntologyEndpoint` (formerly `OntologyClient`).

Pass one backend to replicas, registrations and hosts. A client now exposes parent sessions and pending-action handoff through `client.backend.speculative`. Pass `backend: client.backend` and remove the separate `source` option. Backend factories return the backend directly. Provide the `ReplicaUpstream` service with `{ backend, authentication? }` and omit `kind`. For a managed replica, pass `{ definition, backend }` directly or `{ upstream: { client, ontology? }, context }` for a remote endpoint.

This removes `OntologySource`, `ReplicaConnection` and `client.replication`. Use `SpeculativeReplication` for the optional session operations. Private ports can pass `replica`, `enableRealtime: true`, `dangerouslyAllowInternalAccess: true` and `authorize` to `serveOntologyWorker` to serve child sessions without exposing upstream queries. Workers enforcing a policy require a projected backend. Check `client.backend.speculative` for session support. Protocol discovery describes optional operations such as `watch`, `delivery`, `changes` and `speculative`. Call `execute` directly. Session-only endpoints return `NotImplemented` for finite queries.

Upgrade RPC clients and servers together to protocol v3. The `LiveQuery` RPC carries either result batches or retained frames. A result stream requires `Query` and `Watch` access. Retained requests pass the document and optional client to `LiveQuery` authorization. The system binding also requires `System`. `makeOntologyBackend` accepts a native `liveQuery` provider for projections and groups. Consumers can use `liveQuery` and `materializeQuery` from `@party-stack/ontology-backend/query`. A change feed must declare `mode: "journal"` or `mode: "projection"`.

Use `backend.execute(document, { inputs })` for finite results and `readObjects(backend, subset)` for complete objects with coverage metadata. Replace `watchSubset(subset)` with `watch(objectDocument(subset))`. Adapters negotiate each document with `supports`, `execute` and `watch`. Support can vary by literal. The planner retains row counts to guide join order and checks read and watch support afresh. Foundry and Salesforce project columns in eligible reads.

Use `ontology.query(query, { readFrom: "replica" })` for a one-time pull-through including optimistic edits. Use `"local"` to read resident rows only. The default remains `"committed"`. Grouped queries support committed and local reads. Custom speculative parents must honor the third argument of `read(session, view, consistency)`. For `"replica"`, synchronize and hold the selection through snapshot capture. Live speculative parents must support retained `liveQuery` delivery and can start with snapshot replacements. The subscription owns demand for the whole view. The separate parent `Demand` and `Changes` RPCs are gone.

Set `waitFor` on replica reads to choose when the first result is sufficient. `"local"` allows resident rows while demand loads, `"prefix"` waits for a proven leading range or complete answer, and `"complete"` waits for coverage of the requested result. Ready snapshots report `completeness` and, for partial ordered results, `prefixLength`. An empty confirmation can advance progress without changing the data.

Use `ontology.liveQuery(query).subscribe({ onData, onError })` or pass a listener and read `getSnapshot()`. Use `ontology.system.liveQuery(query)` for pending action summaries. The public replica interface replaces `observeSubset`, `observeSource` and `outbox.observe` with live queries. Read the local owner's pending requests from `outbox.entries`, a live query. Replace `pins.collection` and `pins(descriptor).collection` with their `entries` handles. Use `ontology.system.liveQuery(systemQuery.from({ replica: "Replica" }))` instead of `system.objects.Replica`. Devtools attributes SDK snapshots to physical demand through `diagnostics.queryPlan` and shows the original query. The replica owns view generations and action interests. Native snapshot and incremental delivery share one subscription. Both accept multiple full-object roots in one QueryDocument. Replace `ObjectSelection` and `StateSelection` with queries. Use the `system` ontology binding for a PendingAction root. Replace `parent.accept` with `parent.submit`. Submission now returns only after durable parent acceptance. Read state from the stream or call `parent.read` for a snapshot. Update authorization rules for the single `Submit` operation. Outbox controls now use system actions. Bind retry safety per action, scope a journal with `changes.objectTypes`, share a dataset version with `makeQueryCheck({ intervalMs, version })` returned by `check(document)`, and query journal metadata with `queryChanges`.

A policy-bound owned backend can serve committed selections and `changes.mode: "projection"`. Apply coalesced puts and deletes against the previous view, or replace it after `HistoryExpired`. Use `queryChanges(..., { requireHistory: true })` to require a journal. Speculative sessions and raw commits remain private.

Use `seedOntology(ir, description)` from `@party-stack/ontology-seed` to generate typed, validated rows for a demo or replayable workload. The same package provides `syntheticOntology` and `describeOntology` for large definitions. Full queries and selected subscriptions now prepare lazy indexes on owned backends. Query inputs use `compileEffectStruct(ir, fields)` to reuse a compiled registry or compile only the types needed for those fields.

Growing an ordered demand can reuse its fresh prefix and read just the missing suffix. A short last page or changed boundary is verified before claiming coverage. Single-grant policy reads preserve safe cursors. Long lists of scalar keys use a membership set within a single evaluation.

SQLite now batches initial index population, including case-insensitive entries, within the configured statement parameter budget.

Generate variable-length text and shared or unique attachment handles in reproducible test workloads. Attachment bytes stay outside rows.

Blob retention transactions now accept `retainMany` for a page of owners. Pass one complete list of handles for each owner, including an empty list to release an owner. This replaces the optional `ownersWithRoots` probe.

Declare `Table.make({ name, keyField })` when the named top-level field always equals the storage key. Owned ontology tables and replica base tables now share this optimization. Bounded IndexedDB reads seek by key before loading row data, including for a primary-key tiebreaker. Large ID sets are indexed during residual and authorization filter evaluation.

Use `replica.liveQuery(document)` to receive change batches. Apply removals first, then place the changed rows in the supplied order after the given source key (null starts the list). Whole values replace a root. A reset starts a new view. Use `materializeQuery(stream)` for snapshots or `queryMaterializer()` to manage a view yourself. The SDK's `ontology.liveQuery` still exposes ready-to-render snapshots. Single-source projections now maintain ordering and window membership incrementally, including when the key and sort fields are absent from the projection.

Continue a typed query with `.after(lastRow)` for stored fields. The SDK uses the ontology primary key. For projections or computed orders, use `.afterCursor({ values: [last.title], key: last.id })`. Pass one value per order in declaration order. Increase the limit instead when earlier rows should stay in the view.

Live queries with `readFrom: "local"` can maintain grouped results, distinct choices, counts, sums, averages, extrema and percentiles as rows change. Edits update affected groups and their ordered page. The default grouped read continues to aggregate at the source, so opening a summary does not pull a table onto the device.

Pass `{ checkpoint: true }` to a live query to recover local input membership after restart. The replica keeps bounded lists of keys, replays changed identities against the current visible rows and falls back to a fresh read if it cannot prove continuity.

The definition follower now uses the public query feed. `replica.demand.acquire` returns a local `{ revision }` receipt so a mirror can wait until it has applied an acquired result. Query the private `PendingAction.entry` on `replica.outbox.liveQuery` only from the local owner. Public system queries continue to return summaries.

Pass typed queries or query documents to `tx.query` in SDK functions and actions, and use `tx.get(objectType, key)` for one whole row. The executor reads the current transaction directly. Remove callback-style TanStack queries, `createReadTx` and `OntologyMutatorObjects`. Foundry staged-write adapters can implement the same transaction reads through their ambient client.

Use `useLiveQuery` and `useLiveSuspenseQuery` from `@party-stack/ontology-react` with typed queries, query documents or SDK handles. Equivalent active queries share one producer per view. Read settings and inputs participate in identity. A suspended transition keeps the visible result active until its replacement commits.

Declare a typed projection with `query.fragment("Task", task => ({ title: task.title }))`, call it inside a parent selection, and pass the value to a child typed with `FragmentData<typeof preview>` from `@party-stack/ontology/query`. The devtools Vite plugin tracks these props alongside native query hooks and shows their fields on the shared scan. Nested projections keep their object identity when only sibling fields change on incremental flat queries.

Live queries with direct equality relationships maintain a reverse index of matching parents. A child edit updates only its matching projections. Identical lookups share a scan, and each distinct child window retains its own limit and offset.

Pass `{ fragments: ["preview", "tasks"] }` on a typed live entity query to receive stable references. `useFragment(ref)` reads one selected field. `useListFragment(ref)` uses the included child list and can request a larger limit for a single parent.

The SDK drops its TanStack DB dependencies and no longer emits collection descriptors. Regenerate your SDK and remove stale `collections.ts` files. Use the generated `query` with `ontology.liveQuery` or the native hooks. Replace `cachedObjects` with `{ readFrom: "local" }`. Use `authenticationQuery`, `metaQuery` and `foundryPlatformQuery` for their respective ontologies. Remove `DbProvider` and `dbClient` from ontology setup. Unrelated TanStack Start and Router integrations are unchanged.

To keep TanStack DB, install `@party-stack/ontology-tanstack-db` and run `ontology-tanstack-db generate`. Use `createTanStackDb(view)`, pass the returned `client` to `DbProvider` and call `cleanup()` before closing the view. The adapter ships its own DB patches. Use `pnpm exec ontology-tanstack-db setup` and `check`. Commit the copied patch files along with pnpm's workspace configuration and lockfile.

Local live queries maintain equality-correlated `exists` and `not(exists(...))` filters by tracking matching counts, including parameterized queries and ordered pages. Queries with explicit join-direction hints and remote reads retain the general planner. Finite queries, replica inputs and subscription subsets now share scan lowering.

Open large definitions with lazy secondary indexes and keep replica progress separate from the stored definition. A replica upgrades the previous position on open and preserves cached rows and pending edits. Once upgraded, use the new replica version for that cache. Older readers will reject the new position.

Owned backends reuse validated model signatures using optional Tables change tokens and use primary-key lookups for small key filters. Upgrade all writers to the same version before migrating shared definitions. Use Tables for writes to tracked data. Custom drivers without tracking continue to read and validate the complete stamp.

Authorized feeds narrow simple parent grants to the affected children. Verify the saved membership when consuming a cursor after a change. Query planning can batch a scalar equality join against a compatible primary key even without a link declaration.

Owned queries can use the project keys granted in a snapshot to read allowed child rows in batches, including per-parent windows. Conditional fields and competing paths retain separate policy evaluation. A page of child rows alone can reuse the relationship planner to visit selective parents first or check matching children in order.

Pass `module: release.manifest` and resolved functions to `makeOwnedBackend` to install a guarded upgrade and serve compatible callers with `atRevision`. Use `adopt` only for known unversioned layouts. Open a fresh backend on activation and refresh snapshots after a rewrite. `storage.read` now joins an existing snapshot. `withReadTransaction` continues to require a new boundary. Use `applyOntologyPatch(ir, edits)` from `@party-stack/ontology-spec` to edit an in-memory draft. `makeEditableMetadataBackend` supports the authorized `patchOntology` action with a draft version and durable invocation receipts. Metadata edits and deployment are separate.

Open a replica with `onDefinitionChange: { migrate: release.manifest }` to retain compatible offline rows and downloads across releases. The same upgrade plan translates queued actions, preserves already accepted requests and blocks unsafe retries. One-step unambiguous field moves and required scalar defaults can finish rewriting rows in resumable pages after open. Other conversions remain atomic at startup. Stale coverage must be acquired again. With no known path, opening fails without erasing the cache. The existing `"error"` and `"reset"` policies remain available.

Owned stores can now supply exact whole-document execution, planning hints, native committed live queries, bulk append and expiration independently. Build lazy indexes only for the query roots left to the shared evaluator. Use `tx.append` for a batch of new keys and `rowRetention` to schedule bounded expiration by a required timestamp. Both paths preserve journal and attachment ownership semantics.

Use the optional `store.capture` factory for commit-ordered native change logs. The initial choice is durable. The PostgreSQL `/postgres-capture` export is an experimental pgoutput reader for dedicated test slots. Opt into `mode: "shared"` only with a separately started `makePostgresReplicationManager`. This operator writes an indexed replay log and advances its assigned slot after commit.

Automatic query projections now expose build and usage measurements. Idle cleanup is bounded and keeps explicit indexes. Configure an owned backend with `maintenance.indexIdleMs` or a replica with `cache.indexes`, including optional module pins.

SQLite and PostgreSQL can reduce exact aggregates and correlated existence queries before returning rows. PostgreSQL uses native booleans, named scalar domains and flat scalar arrays. Opening an existing typed layout can take a table lock to convert its columns.

Versioned modules use typed scalar columns on SQLite and PostgreSQL with compound, membership and size access paths. Existing generic stores require explicit adoption. Finite document plans can project columns. Reads establishing entity coverage still load complete rows.

Single-tag membership windows seek directly to the cursor. Built-in IndexedDB and Web Runtime tables upgrade to v3 automatically. This replaces the layout option. A v1 upgrade rewrites each indexed row once in an exclusive transaction. V2 rows already have the required format. Older writers cannot reopen upgraded partitions. Indexes added to populated tables use compact records. Failed native request creation aborts the full batch, including earlier pages.

Use `prepareOwnedUpgrade` to deploy a versioned authority in resumable steps. A stable property rename can reuse the existing row encoding. Other changes can copy to a new layout while the old contract keeps serving. The host explicitly requests activation or cancellation. Supply `schedule` to drive bounded steps from the runtime scheduler, or call `advance` manually.

A store can supply `store.migrations` to own a physical upgrade. The `@party-stack/sql-ontology-storage/postgres-migrations` entry supports concurrent PostgreSQL index builds over existing columns and verifies the resulting indexes before activation.

Use the optional ontology `id` for stable contract identity across installations. It participates in contract checks and survives metadata pulls. Access named values on authored and pulled definitions with `typeof app.Types.UserId`.

Use `dehydrateReplica` to seed a new replica from a trusted server page. A confirmed, unwindowed whole-object selection can resume from its journal cursor. Other sources revalidate the rows, and existing caches always win.
