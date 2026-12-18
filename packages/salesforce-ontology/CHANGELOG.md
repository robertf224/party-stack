# @party-stack/salesforce-ontology

## 0.8.5

### Patch Changes

- Updated dependencies [42bc399]
- Updated dependencies [4c8c912]
- Updated dependencies [4dc0dce]
- Updated dependencies [4dc0dce]
- Updated dependencies [1d51d10]
    - @party-stack/ontology-spec@0.11.0
    - @party-stack/ontology-backend@0.11.0
    - @party-stack/ontology@0.30.0
    - @party-stack/icons-salesforce-lightning@0.2.3
    - @party-stack/runtime@0.8.0
    - @party-stack/ontology-storage@0.7.0
    - @party-stack/connect@0.6.0

## 0.8.4

### Patch Changes

- Updated dependencies [549dba5]
- Updated dependencies [549dba5]
    - @party-stack/ontology-storage@0.6.1
    - @party-stack/ontology-spec@0.10.1
    - @party-stack/connect@0.5.4
    - @party-stack/ontology@0.29.2
    - @party-stack/ontology-backend@0.10.6
    - @party-stack/runtime@0.7.11

## 0.8.3

### Patch Changes

- 9a54842: A backslash in a LIKE or ILIKE pattern makes the character after it literal: `50\%%` matches values that start with "50%", and `a\_b` matches only "a_b". Before, `%` and `_` were always wildcards and a backslash was an ordinary character, so a search could not match those characters literally. `escapeLike(text)`, exported from `@party-stack/ontology-spec/query` and `@party-stack/ontology-storage`, turns typed text into a pattern that matches it as typed.

    Every evaluator agrees: the reference evaluator, storage's matcher and index planner, the SQLite and PostgreSQL stores, the DuckDB compiler (`ESCAPE '\'`), and TanStack DB through the dependency patch. The Foundry adapter unescapes a pattern's literal start before sending it as an equality or a string range. Salesforce metadata search uses the shared matcher. Better Auth escapes the values in its `contains`, `starts_with`, `ends_with` and case-insensitive equality filters, so they no longer fall back to local filtering when a value holds `%` or `_`. Devtools no longer highlights escaped characters as wildcards.

    A pattern that relied on a backslash being literal must now double it: `a\\b`.

- Updated dependencies [9a54842]
- Updated dependencies [a61a310]
- Updated dependencies [9a54842]
- Updated dependencies [d92dccf]
- Updated dependencies [9a54842]
    - @party-stack/connect@0.5.3
    - @party-stack/ontology-storage@0.6.0
    - @party-stack/ontology-spec@0.10.0
    - @party-stack/ontology-backend@0.10.5
    - @party-stack/ontology@0.29.1
    - @party-stack/runtime@0.7.10
    - @party-stack/icons-salesforce-lightning@0.2.2
    - @party-stack/salesforce-client@0.2.1

## 0.8.2

### Patch Changes

- Updated dependencies [8d41be5]
- Updated dependencies [47380d7]
- Updated dependencies [67af9f5]
    - @party-stack/ontology@0.29.0
    - @party-stack/ontology-backend@0.10.4
    - @party-stack/connect@0.5.2

## 0.8.1

### Patch Changes

- 125cee3: Declare `sideEffects` in package.json, so bundlers can drop the modules an app imports but doesn't use. `@party-stack/design-system` lists its CSS.
- Updated dependencies [125cee3]
    - @party-stack/connect@0.5.1
    - @party-stack/icons-salesforce-lightning@0.2.2
    - @party-stack/ontology-backend@0.10.3
    - @party-stack/ontology-spec@0.9.1
    - @party-stack/ontology-storage@0.5.4
    - @party-stack/ontology@0.28.4
    - @party-stack/runtime@0.7.9
    - @party-stack/salesforce-client@0.2.1

## 0.8.0

### Minor Changes

- 64cdb0b: Make the Salesforce client an Effect service.

    - `@party-stack/salesforce-client`: `SalesforceClient` is a service over `HttpClient`, built with `SalesforceClient.make` or `SalesforceClient.layer` in place of `createSalesforceClient`. Operations return Effects, decode responses with Schema, and fail with a `SalesforceError` whose reason is `ApiError`, `TransportError`, `InvalidResponse` or `InvalidConfiguration`; `SalesforceApiError` is gone. Interruption replaces `withSignal`. `@party-stack/salesforce-client/testing` provides a stub client and error constructors.
    - `@party-stack/salesforce-ontology`: the backends and metadata loaders call the client in Effect and map its errors to `BackendError` with `toBackendError`. `makeSalesforceConnectionClient` returns the Effect client.
    - `@party-stack/connect`: `toHttpClient(egress)` serves a connection's egress as an Effect `HttpClient`. An egress failure is the cause of its `TransportError`.

### Patch Changes

- Updated dependencies [64cdb0b]
    - @party-stack/salesforce-client@0.2.0
    - @party-stack/connect@0.5.0
    - @party-stack/icons-salesforce-lightning@0.2.1
    - @party-stack/ontology@0.28.3
    - @party-stack/ontology-backend@0.10.2
    - @party-stack/ontology-spec@0.9.0
    - @party-stack/ontology-storage@0.5.3
    - @party-stack/runtime@0.7.8

## 0.7.3

### Patch Changes

- 38c2ef4: Drop the `@bobbyfidz/panic` dependency. Failed checks throw the same errors as before.
- Updated dependencies [38c2ef4]
- Updated dependencies [9724f3f]
    - @party-stack/ontology@0.28.2
    - @party-stack/ontology-spec@0.9.0
    - @party-stack/salesforce-client@0.1.3
    - @party-stack/connect@0.4.12
    - @party-stack/icons-salesforce-lightning@0.2.1
    - @party-stack/ontology-backend@0.10.2
    - @party-stack/ontology-storage@0.5.3
    - @party-stack/runtime@0.7.8

## 0.7.2

### Patch Changes

- 973aee5: Require Effect 4.1.
- Updated dependencies [973aee5]
    - @party-stack/connect@0.4.11
    - @party-stack/ontology@0.28.1
    - @party-stack/ontology-backend@0.10.1
    - @party-stack/ontology-spec@0.8.1
    - @party-stack/ontology-storage@0.5.2
    - @party-stack/runtime@0.7.7
    - @party-stack/icons-salesforce-lightning@0.2.1
    - @party-stack/salesforce-client@0.1.2

## 0.7.1

### Patch Changes

- Updated dependencies [74f7bc4]
- Updated dependencies [ff24734]
- Updated dependencies [c566a0f]
    - @party-stack/ontology-backend@0.10.0
    - @party-stack/ontology-storage@0.5.1
    - @party-stack/ontology-spec@0.8.0
    - @party-stack/ontology@0.28.0
    - @party-stack/connect@0.4.10
    - @party-stack/icons-salesforce-lightning@0.2.1
    - @party-stack/runtime@0.7.6
    - @party-stack/salesforce-client@0.1.2

## 0.7.0

### Minor Changes

- ff7d0b8: Rename query functions to functions, so they no longer read as part of the query language.

    - The IR's `queryFunctionTypes` is now `functions`, and `QueryFunctionTypeDef` is `FunctionDef`. Regenerate generated ontology files.
    - `LiveOntology.queryFunctions` is now `LiveOntology.functions`.
    - The backend method `queryFunction` is now `executeFunction`, and the `QueryFunction` RPC is `ExecuteFunction`.
    - Policy rules for functions are `policy.functions`, and each names its function as `function` (was `queryFunctionType`). Encrypted-value targets name it the same way.
    - Generated ontology types list functions under `functions`, and helpers follow (`FunctionName`, `FunctionByName`).
    - The meta ontology's `QueryFunctionType` object type is now `Function` (`meta.objects.Function`). Its generated type is `Function`, exported from `@party-stack/ontology` as `MetaFunction`.

    Replicas keep their cached rows: the definition contract changes once, and the reset plan clears no object type. A meta replica refetches function definitions.

### Patch Changes

- Updated dependencies [404f0df]
- Updated dependencies [ff7d0b8]
- Updated dependencies [db0983d]
    - @party-stack/ontology-spec@0.7.0
    - @party-stack/ontology-storage@0.5.0
    - @party-stack/ontology-backend@0.9.0
    - @party-stack/ontology@0.27.0
    - @party-stack/connect@0.4.9
    - @party-stack/runtime@0.7.5

## 0.6.15

### Patch Changes

- Updated dependencies [50f272b]
    - @party-stack/ontology-spec@0.6.0
    - @party-stack/ontology-storage@0.4.5
    - @party-stack/ontology-backend@0.8.4
    - @party-stack/connect@0.4.8
    - @party-stack/ontology@0.26.5
    - @party-stack/runtime@0.7.4

## 0.6.14

### Patch Changes

- Updated dependencies [f72f140]
    - @party-stack/ontology@0.26.4

## 0.6.13

### Patch Changes

- Updated dependencies [23654df]
- Updated dependencies [87b9e57]
    - @party-stack/ontology-backend@0.8.3
    - @party-stack/ontology-storage@0.4.4
    - @party-stack/ontology-spec@0.5.3
    - @party-stack/connect@0.4.7
    - @party-stack/ontology@0.26.3
    - @party-stack/runtime@0.7.3

## 0.6.12

### Patch Changes

- Updated dependencies [e39bc5b]
- Updated dependencies [96eccdb]
- Updated dependencies [d3ac301]
- Updated dependencies [a497446]
- Updated dependencies [70a53a9]
- Updated dependencies [d08dd62]
- Updated dependencies [a4219bc]
- Updated dependencies [96eccdb]
- Updated dependencies [146a569]
    - @party-stack/ontology-backend@0.8.2
    - @party-stack/ontology@0.26.2
    - @party-stack/ontology-storage@0.4.3
    - @party-stack/connect@0.4.6
    - @party-stack/runtime@0.7.2

## 0.6.11

### Patch Changes

- Updated dependencies [b2c7d07]
- Updated dependencies [6bf1653]
- Updated dependencies [3f602c2]
    - @party-stack/ontology-storage@0.4.2
    - @party-stack/ontology-spec@0.5.2
    - @party-stack/ontology@0.26.1
    - @party-stack/connect@0.4.5
    - @party-stack/ontology-backend@0.8.1
    - @party-stack/runtime@0.7.1

## 0.6.10

### Patch Changes

- Updated dependencies [42fe34d]
- Updated dependencies [a487c50]
    - @party-stack/ontology-backend@0.8.0
    - @party-stack/ontology@0.26.0
    - @party-stack/connect@0.4.4

## 0.6.9

### Patch Changes

- Updated dependencies [a8e5856]
    - @party-stack/ontology-spec@0.5.1
    - @party-stack/ontology-storage@0.4.1
    - @party-stack/ontology-backend@0.7.0
    - @party-stack/ontology@0.25.0
    - @party-stack/runtime@0.7.0
    - @party-stack/connect@0.4.3

## 0.6.8

### Patch Changes

- Updated dependencies [babd85a]
    - @party-stack/ontology-spec@0.5.0
    - @party-stack/ontology-backend@0.6.0
    - @party-stack/ontology@0.24.0
    - @party-stack/ontology-storage@0.4.0
    - @party-stack/connect@0.4.2
    - @party-stack/runtime@0.6.3

## 0.6.7

### Patch Changes

- @party-stack/ontology@0.23.7

## 0.6.6

### Patch Changes

- Updated dependencies [0f3d26a]
    - @party-stack/ontology-backend@0.5.0
    - @party-stack/ontology@0.23.6
    - @party-stack/connect@0.4.1

## 0.6.5

### Patch Changes

- Updated dependencies [94fe53b]
- Updated dependencies [eabf393]
    - @party-stack/connect@0.4.0
    - @party-stack/ontology-backend@0.4.0
    - @party-stack/ontology@0.23.5

## 0.6.4

### Patch Changes

- Updated dependencies [d83db65]
    - @party-stack/ontology-spec@0.4.0
    - @party-stack/connect@0.3.3
    - @party-stack/ontology@0.23.4
    - @party-stack/ontology-backend@0.3.2
    - @party-stack/ontology-storage@0.3.1
    - @party-stack/runtime@0.6.2

## 0.6.3

### Patch Changes

- Updated dependencies [22939ac]
    - @party-stack/ontology@0.23.3

## 0.6.2

### Patch Changes

- Updated dependencies [7f13a4d]
    - @party-stack/ontology-backend@0.3.1
    - @party-stack/connect@0.3.2
    - @party-stack/ontology@0.23.2

## 0.6.1

### Patch Changes

- @party-stack/ontology@0.23.1

## 0.6.0

### Minor Changes

- 400f04c: **Breaking:** storage filters are now ontology-spec expressions. `Query.where` is a spec `Expression` from a validated subset over the `row` binding (`rowBinding`): row fields (`getAt` paths), literals, `length` of a field, eq/ne/lt/lte/gt/gte, `in` with a literal list, `contains`, `like`/`ilike`, and/or/not. The separate `Predicate` AST (`{ op, left, right }`) and its `Operand` type are removed; use the `Filter` type. The `eq`, `inArray`, `and`, … helpers keep their signatures and now build spec expressions, and `filterOperand`, `filterField`, `inValues`, `rebindFilter` and `mapFilterFields` read or rewrite them. `isEmpty` is removed: use `eq(length(field("tags")), 0)`, which also matches a missing list.

    Spec `length` now lowers to storage `length` for any comparison and bound, on list and string fields, instead of only as an emptiness test rewritten to `isEmpty`. A list with a size index answers every `length` comparison from that index in memory, IndexedDB and SQL storage. Without one, SQL storage compiles an emptiness test (`= 0`, `> 0`, …) from the list's multi-entry projection with `json_array_length`, and memory and IndexedDB storage evaluate `length` on rows; string lengths are always evaluated on rows. Foundry sends `length(array) == 0` (and `< 1`, `<= 0`) as `isNull`, and `> 0` (`>= 1`) as its negation, both exact.

    `compileObjectSubset` now validates and normalizes a subset's filter into the storage subset instead of translating it, and `objectSubset` and policy planning embed storage filters back into spec subsets by renaming the binding. Replicas drop persisted coverage and action-retention records whose filters predate this format when they open.

### Patch Changes

- Updated dependencies [bba940a]
- Updated dependencies [400f04c]
    - @party-stack/ontology-storage@0.3.0
    - @party-stack/ontology-backend@0.3.0
    - @party-stack/ontology@0.23.0
    - @party-stack/connect@0.3.1
    - @party-stack/runtime@0.6.1

## 0.5.3

### Patch Changes

- 40a3627: Connect renews rejected credentials for every connector. When a request fails as
  `Unauthenticated`, Connect renews the OAuth token once (shared by concurrent
  rejections), sends a request without a body again, and fails a request with a body as
  retryable for its caller to retry. A credential that cannot be renewed moves the
  connection to `needs-auth`. Access tokens are also renewed a minute before they
  expire instead of five seconds.

    Breaking: `ServiceConnector.acquire` no longer receives `refreshCredential`;
    connectors report a rejection as `Unauthenticated` and Connect handles it.
    Salesforce's connector no longer retries on its own.

    `ConnectionAccess.authentication` is now a `ConnectionLifecycle`: the connection
    monitor plus `credentialVersion` and `refresh(version)`. Pass it to the replica as
    before. When a source rejects an open watch as `Unauthenticated`, the replica asks it
    to renew the credential and reopens the watch once the renewed credential is active.

- Updated dependencies [40a3627]
- Updated dependencies [b9eb3bd]
- Updated dependencies [403708c]
- Updated dependencies [dfefbac]
- Updated dependencies [40a3627]
- Updated dependencies [40a3627]
- Updated dependencies [cc43c56]
- Updated dependencies [40a3627]
    - @party-stack/connect@0.3.0
    - @party-stack/ontology-spec@0.3.1
    - @party-stack/ontology-storage@0.2.2
    - @party-stack/ontology@0.22.2
    - @party-stack/ontology-backend@0.2.2
    - @party-stack/runtime@0.6.0

## 0.5.2

### Patch Changes

- @party-stack/ontology@0.22.1

## 0.5.1

### Patch Changes

- Updated dependencies [501b4a5]
    - @party-stack/ontology-spec@0.3.0
    - @party-stack/ontology@0.22.0
    - @party-stack/connect@0.2.1
    - @party-stack/ontology-backend@0.2.1
    - @party-stack/ontology-storage@0.2.1
    - @party-stack/runtime@0.5.1

## 0.5.0

### Minor Changes

- 92480df: Replace Effection lifetimes with Effect scopes and fibers throughout coordination,
  blob management, and the ontology outbox. Remove the runtime and watcher Effection
  exports and dependencies. Runtime disposal cancels owned work and prevents late
  remote reads from repopulating closed blob storage.

    Use Effect RPC and its browser worker transport for SharedWorker coordination,
    with schema-derived intermediate codecs for Temporal, bigint, undefined, and native
    structured-clone values. Advance the protocol identity to version 4; coordinating
    contexts must run compatible versions. Preserve cancellation, request timeout,
    service FIFO, and lost-response fencing in the browser fallback.

    Acquire replica/runtime change subscriptions before initial snapshots so changes
    racing collection startup or action-status reads cannot be missed. Separate the
    scoped replica service composition from application DbClient collections and add
    scoped host query streams with persisted-only inspection support.

    Forward TanStack subset predicates and supported windows into Replica, preserve
    three-valued comparison semantics, and retain the union of active query views.
    Reuse maintained whole-collection and primary-key coverage without idle snapshot
    refreshes. Repair filtered watch-only snapshots by identity before removing cached
    rows that may have moved out of a query.

    Replace type-wide GC roots and global outbox eviction suppression with persisted
    subset leases and per-action read/query/write dependencies, updated atomically
    during replay. Preserve previous and partial dependencies when replay fails.
    Prepare simple transaction queries and keyed edits without loading a whole type.
    Schedule bounded, scoped replica collection with configurable cache age and batch
    limits; invalidate affected coverage when rows are evicted.

    Remove explicit collection preloads and whole-ontology startup synchronization.
    Forward transaction queries through real TanStack subset demand, including lazy
    join key batches and correlated includes, while keeping all replay reads local.

    Move native blob metadata, generation intents and retention into the
    ontology-storage blobs service. Compose a Tables-backed application facade and
    transactional outbox attachment roots. Preserve metadata/aliases after byte
    eviction; fence stale deletes and late writes, protect active readers, distinguish
    missing cache files from IO errors, and recover abandoned generations conservatively.

    Remove the TanStack persistence coordinator, adapter interfaces, SQLite persistence
    dependencies, and the legacy IndexedDB persistence package. Local collections now
    use scoped Tables-backed views on every runtime, including an owned memory fallback.
    Browser storage invalidations and page-resume events refresh active local demand.
    Keep private connection and installation record demand alive for their service
    lifetime; preserve stable optimistic request identity across canonical storage
    round trips and drain temporary outbox queries before closing their source.

    Submit native Foundry actions without temporary live collections or per-action
    watchers. Convert returned edit identities into durable receipt read-back targets.
    Persist the receipt before confirmation, retry failed/incomplete reads after restart
    without redispatch, and atomically publish confirmed rows with optimistic settlement.

    Port Salesforce snapshots, action submission and query functions directly to the
    Effect backend contract. Reuse a collection-independent SOQL transport and
    synthesize committed CRUD receipts with known identities and explicit partial
    target coverage. Retain conservative read-back for automation effects and polling
    repair until native CDC health/reconnect reporting is available.

    Add consistent local Replica inspection snapshots and an opt-in in-process
    parent/child proof using the same engine. Preserve imported shared state beneath
    local predictions, atomically retire handed-off actions during import, and track
    stable source identity plus ordered updates across reopen. The proof uses complete
    trusted snapshots with manual forwarding and excludes transport, subset sync,
    authorization, blob integration and GC; application wiring remains unchanged.

    Complete the native LiveOntology execution path and remove the collection-oriented
    backend contract, compatibility constructors and duplicate outbox executor. Backend
    bindings acquire scoped services with open(context); provider metadata, query and
    attachment helpers use native snapshots/services. SQLite and Durable Object schema
    initialization happens at acquisition rather than factory construction.

    Persist retry deadlines/budgets and failure details. Support pause/discard-all,
    accepted/confirmed waits, explicit ambiguous retries and verified-receipt recovery.
    Preserve frozen expression time/UUID inputs across replay and forwarding. Save
    receipts before idempotent attachment mapping application and retry failed mapping
    or confirmation after restart without submitting the action again.

- 9298a20: Complete the Party Stack V0 offline-first ontology stack.

    - Use scoped native backends and replicas with optimistic actions, durable outboxes,
      retained query data and attachment bytes. Open cached definitions offline and
      report incompatible updates without silently discarding queued actions.
    - Serve multiple ontologies through HTTP, SharedWorker or local clients. Stateful
      realtime capabilities require explicit `enableRealtime`.
    - Acquire authenticated backends from saved Connect connections. Expose local
      `AuthenticationProvider`/`useAuthentication` APIs, sign-out and forget operations,
      and Better Auth external-session integration.
    - Define authorization with `objects`, action/query-function checks and scoped
      `additionalObjects`. Project errors and receipt identities at policy boundaries.
    - Compose generated collection links and component-local singular/list fragments.
      `useFragment` returns `{ data }`; attachment hooks return values directly with
      Suspense. Action attachment parameters accept File/Blob inputs.
    - Follow declared links in native query sources with `related(row("project"), "issues")`,
      including policies and pin graphs. Pins retain full objects and their attachment
      bytes regardless of scalar projections.
    - Manage named download families through ordinary queryable pin collections and
      optimistic commands. Inspect one query per family with per-input status in devtools.
    - Reduce repeated storage/query/delivery work and use copy-on-write memory indexes.

    This is a breaking migration: upgrade related clients, servers and runtimes together.
    TanStack DB/react-db 1.0.0-rc.1.4 require the tracked patches installed by
    `@party-stack/tanstack-db-patches` in each consuming repository. See the repository
    V0 implementation summary, patch inventory and current guides for migration details.

### Patch Changes

- Updated dependencies [ca220d2]
- Updated dependencies [92480df]
- Updated dependencies [92480df]
- Updated dependencies [9298a20]
- Updated dependencies [05420e3]
- Updated dependencies [92480df]
- Updated dependencies [99f5c47]
    - @party-stack/ontology@0.21.0
    - @party-stack/ontology-backend@0.2.0
    - @party-stack/ontology-storage@0.2.0
    - @party-stack/runtime@0.5.0
    - @party-stack/connect@0.2.0
    - @party-stack/ontology-spec@0.2.0
    - @party-stack/icons-salesforce-lightning@0.2.1
    - @party-stack/salesforce-client@0.1.2

## 0.4.2

### Patch Changes

- 4823958: Align Expo runtime dependencies on SDK 57 and provide a required Expo Blob/File polyfill. Hash Expo storage names, and verify idempotent cleanup closes SQLite before deletion.

    Expose optional awaitable collection refresh utilities and implement full Foundry snapshot refresh, preserving subscriptions and propagating failures. Use fresh committed snapshots for operation acknowledgement when edit history is unavailable.

    Upgrade TanStack DB and integrations to their latest releases and adapt persistence adapters and coordination to explicit storage targets.

- Updated dependencies [4823958]
    - @party-stack/connections@0.3.2
    - @party-stack/oauth@0.3.2
    - @party-stack/ontology@0.20.0
    - @party-stack/runtime@0.4.2
    - @party-stack/salesforce-client@0.1.2

## 0.4.1

### Patch Changes

- bf65731: Migrate workspace builds and checks to Vite+ and TypeScript 7, with shared library and TanStack Start configuration packages. Preserve unbundled ESM library outputs and declarations, enable React Compiler for Start apps, and update React Table to v9.

    Clean up lint findings across packages, fix HTTP header normalization, enable automatic indexing for local collections, and migrate Devtools live queries to the current TanStack DB API. Ontology generation no longer depends on Prettier; generated files retain their existing header and can be formatted by the consuming project.

    Update the Vite React plugins and their React Compiler integration, and test React libraries and example apps against React 19.3.

- Updated dependencies [bf65731]
    - @party-stack/connections@0.3.1
    - @party-stack/errors@0.2.1
    - @party-stack/icons-salesforce-lightning@0.2.1
    - @party-stack/oauth@0.3.1
    - @party-stack/ontology@0.19.1
    - @party-stack/runtime@0.4.1
    - @party-stack/salesforce-client@0.1.2

## 0.4.0

### Minor Changes

- e81553c: Upgrade TanStack DB dependencies and peer requirements to DB 0.12.1, React DB 0.5.5, Query DB Collection 1.4.0, SQLite persistence core 0.4.5, and Expo/Node SQLite persistence 0.2.30. Register Temporal constructors in Node and Expo so upstream SQLite serialization preserves Instant and PlainDate values, including nested values, metadata, and replay. Centralize Temporal encoding for coordination requests, responses, and events; outbox entries persist raw values without an outbox-specific codec. Clone outbox edits through the shared codec. IndexedDB retains its standalone storage codec.

    Update IndexedDB persistence and runtime coordination for the required atomic resume snapshots, remote subset lease lifecycle, and leader-side committed transactions. Runtime persistence now uses `PersistedCollectionPersistence` (`{ adapter, ... }`), preserving standard collection and mode resolvers while supplying Party Stack’s shared coordinator. Custom adapters must implement `loadResumeSnapshot`.

    Maintain only changed rows, metadata, and index entries during IndexedDB commits instead of rewriting complete collections. Reuse existing indexes and lazily rebuild legacy index summaries once. Abort failed index maintenance atomically with row writes.

    Preserve nanosecond precision for Instant range indexes and chronological PlainDate ordering across negative and extended years. Older index encodings fall back to scans until rebuilt.

    Retain adapter-level schema mismatch checks and stale-adapter fencing in IndexedDB. Node and Expo retain their full factory results, and IndexedDB exposes an equivalent `createIndexedDBPersistence` factory. Collections resolve adapters for their requested schema version and mismatch policy; coordinator operations use the selected adapter. IndexedDB creates collection-owned adapters over one shared connection without retaining a version/policy or collection-ID adapter cache. Upgrade existing IndexedDB databases without discarding rows. Release collection adapter bindings and cached coordinator positions when the last collection subscription closes.

    Bound transaction deduplication and replay history, replay missed commits with rows and metadata, and reload when a baseline replacement, history gap, or large change set prevents incremental recovery.

    Use ordered IndexedDB cursors for homogeneous supported indexes and stop after a filtered page. Preserve cursor boundary ties, fall back for other ordering semantics, and select metadata-bearing rows using a dedicated index. Match nested expression paths exactly, merge partial row updates, and respect metadataChanged.

    Pin broadcast RPC retries to the original elected node and leadership term, discover the leader before the first request, and surface uncertain outcomes as `INDETERMINATE` instead of repeating work after takeover. Coordination wire protocol version is now 3; all communicating runtimes must use the same version. Retain replies throughout the retry window and reject new remote calls when retry retention is full. Preserve row metadata in local mutation coordination and advance cached positions only after storage succeeds.

    Scope remote subset acquisition IDs by collection as well as options identity, so releasing a reused query options object in one collection cannot lose another collection’s lease.

    Release broadcast reply payloads when their retention window expires while idle, and clear reply, client, and listener caches on shutdown. Bound IndexedDB initialization bookkeeping to 128 collection IDs while capturing each operation’s schema epoch, clear it on close, and handle close during database opening. Release failed remote subset leases and their retained options before reporting the original load failure.

    Bound host-side collection position caches for client-only collections and restore evicted positions from durable stream state, falling back to an atomic resume snapshot when `getStreamPosition` is absent. Remove rejected position initialization promises so subsequent attempts can recover.

    Preserve Temporal values inside Maps and Sets in IndexedDB, escape storage tag-shaped application objects, and reject unsupported Temporal kinds atomically. Preserve cyclic cloneable containers without adapter-level retention. Verify native bigint, Date, non-finite numbers, and undefined through reopening, metadata, and replay, plus bigint equality/range filtering and numeric pagination with and without indexes.

    Use ordered compound bigint keys for indexed equality/ranges and cursor pagination without limiting values to 64 bits. Ignore legacy bigint index encodings until lazily rebuilt once; reuse version 2 indexes that contain no bigint, and preserve incremental maintenance when their first bigint is written.

    Verify shared upstream persistence contract cases against SQLite and IndexedDB, including native Chromium storage. Add manually runnable real two-tab coordinator scenarios. Refresh active collections after missed final commits on page resume, and reconcile overlapping local acknowledgements and other commits that upstream otherwise skips. Remove listeners, pending envelope state, and reconciliation timers during collection teardown.

    Upgrade the physical IndexedDB database to version 3 to index committed term/sequence identities for deduplication, preserving existing rows and legacy transaction-ID records. Observe aborted transaction and mutation promises without unhandled rejections. Short-circuit empty indexed intersections and benchmark native IndexedDB pagination and incremental writes.

    Enable object persistence in the issue tracker demo and keep cached issues/projects visible while remote subsets are loading. Record the remaining optimistic-read readiness gap in an expected-failure regression test. Browser contract suites remain available to run manually.

### Patch Changes

- Updated dependencies [e81553c]
    - @party-stack/connections@0.3.0
    - @party-stack/oauth@0.3.0
    - @party-stack/ontology@0.19.0
    - @party-stack/runtime@0.4.0
    - @party-stack/salesforce-client@0.1.1

## 0.3.0

### Minor Changes

- 43dd60e: Add provider-neutral icon descriptors, canonical provider mappings and renderers, and ontology icon metadata conversion for Foundry and Salesforce.

### Patch Changes

- Updated dependencies [43dd60e]
    - @party-stack/icons-salesforce-lightning@0.2.0
    - @party-stack/ontology@0.18.0

## 0.2.0

### Minor Changes

- 0e5e6d3: add non-live backend adapter mode for request-scoped ontology operations

### Patch Changes

- Updated dependencies [0e5e6d3]
    - @party-stack/ontology@0.17.0

## 0.1.13

### Patch Changes

- d1a1805: Upgrade the TanStack DB ecosystem, including DB 0.9.2, React DB 0.4.1, query DB collection 1.2.15, and SQLite persistence 0.2.23. Foundry and remote subset loads now propagate cancellation without sharing abortable transports.
- Updated dependencies [d1a1805]
    - @party-stack/connections@0.2.7
    - @party-stack/oauth@0.2.7
    - @party-stack/ontology@0.16.8
    - @party-stack/runtime@0.3.7

## 0.1.12

### Patch Changes

- Updated dependencies [c545376]
    - @party-stack/ontology@0.16.7

## 0.1.11

### Patch Changes

- 316b641: Downgrade TanStack DB and its adapters to the versions used by the working Streamline development environment.
- Updated dependencies [316b641]
    - @party-stack/connections@0.2.6
    - @party-stack/oauth@0.2.6
    - @party-stack/ontology@0.16.6
    - @party-stack/runtime@0.3.6

## 0.1.10

### Patch Changes

- 6e2e337: downgrade db deps
- Updated dependencies [6e2e337]
    - @party-stack/connections@0.2.5
    - @party-stack/ontology@0.16.5
    - @party-stack/runtime@0.3.5
    - @party-stack/oauth@0.2.5

## 0.1.9

### Patch Changes

- cd0b360: improve salesforce integration, fix outbox settlement + handle missing pks
- Updated dependencies [cd0b360]
    - @party-stack/salesforce-client@0.1.1
    - @party-stack/ontology@0.16.4
    - @party-stack/oauth@0.2.4
    - @party-stack/connections@0.2.4
    - @party-stack/runtime@0.3.4

## 0.1.8

### Patch Changes

- 81d897a: update db deps + start handling contains pushdown in foundry
- Updated dependencies [81d897a]
- Updated dependencies [d2e1dbd]
    - @party-stack/connections@0.2.3
    - @party-stack/ontology@0.16.3
    - @party-stack/runtime@0.3.3
    - @party-stack/oauth@0.2.3

## 0.1.7

### Patch Changes

- 98faee7: fix authoritative action param resolution, foundry codec issues, and foundry sync resolution
- Updated dependencies [98faee7]
    - @party-stack/ontology@0.16.2

## 0.1.6

### Patch Changes

- c366eb9: fix foundry user loading, null handling, and object-set-watcher crashes
- Updated dependencies [c366eb9]
    - @party-stack/ontology@0.16.1

## 0.1.5

### Patch Changes

- Updated dependencies [2538365]
    - @party-stack/ontology@0.16.0

## 0.1.4

### Patch Changes

- Updated dependencies [81d84bb]
    - @party-stack/ontology@0.15.0

## 0.1.3

### Patch Changes

- Updated dependencies [05ff1a7]
    - @party-stack/ontology@0.14.0

## 0.1.2

### Patch Changes

- Updated dependencies [8791727]
    - @party-stack/ontology@0.13.2

## 0.1.1

### Patch Changes

- Updated dependencies [52d8adc]
    - @party-stack/ontology@0.13.1
    - @party-stack/runtime@0.3.2
    - @party-stack/connections@0.2.2
    - @party-stack/oauth@0.2.2
