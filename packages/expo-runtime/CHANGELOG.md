# @party-stack/expo-runtime

## 1.0.12

### Patch Changes

- ccc0ea1: Read cached attachments in the persistent Expo runtime with bounded, read-only file handles. A handle that fails to close no longer affects the read's result.

    Creating an unnamed attachment again under the same ID no longer fails with a conflict. The store reported its hashed filename as the attachment's name. Files whose type Expo can't determine are now reported as `application/octet-stream`.

    The file store can also look up a local URI by storage key without streaming bytes through JavaScript. Look up the URI for each use because storage may delete the file after release, eviction or replacement. The attachment ID lookup in #333 checks retention before resolving the URI.

- 7fdce6c: Read cached attachments in Expo's memory runtime once per playback and emit bounded chunks. This avoids copying the full attachment for each chunk on Hermes.
- 4dc0dce: Rename `links` to `networkLinks` on the runtime service, runtime options and test fixtures. Pass `networkLinks` to `Runtime.make` and read `runtime.networkLinks` to monitor device connectivity.
- Updated dependencies [42bc399]
- Updated dependencies [4dc0dce]
- Updated dependencies [4dc0dce]
- Updated dependencies [1d51d10]
    - @party-stack/ontology-backend@0.11.0
    - @party-stack/ontology-server@0.17.0
    - @party-stack/runtime@0.8.0
    - @party-stack/ontology-storage@0.7.0
    - @party-stack/sql-ontology-storage@0.5.0

## 1.0.11

### Patch Changes

- Updated dependencies [549dba5]
    - @party-stack/ontology-storage@0.6.1
    - @party-stack/ontology-backend@0.10.6
    - @party-stack/ontology-server@0.16.8
    - @party-stack/runtime@0.7.11
    - @party-stack/sql-ontology-storage@0.4.6

## 1.0.10

### Patch Changes

- d92dccf: Expo replicas now read SQLite delivery pages asynchronously and yield while preparing rows. A newer view can replace an unpublished capture without any application configuration. Avoid redundant coverage scans, row reads and attachment updates when installing a new view.
- Updated dependencies [a61a310]
- Updated dependencies [9a54842]
- Updated dependencies [d92dccf]
- Updated dependencies [9a54842]
    - @party-stack/ontology-storage@0.6.0
    - @party-stack/sql-ontology-storage@0.4.5
    - @party-stack/ontology-backend@0.10.5
    - @party-stack/ontology-server@0.16.7
    - @party-stack/runtime@0.7.10
    - @party-stack/expo-worker@0.1.2

## 1.0.9

### Patch Changes

- Updated dependencies [47380d7]
    - @party-stack/ontology-backend@0.10.4
    - @party-stack/ontology-server@0.16.6
    - @party-stack/sql-ontology-storage@0.4.4

## 1.0.8

### Patch Changes

- Updated dependencies [125cee3]
    - @party-stack/expo-worker@0.1.2
    - @party-stack/ontology-backend@0.10.3
    - @party-stack/ontology-server@0.16.5
    - @party-stack/ontology-storage@0.5.4
    - @party-stack/runtime@0.7.9
    - @party-stack/sql-ontology-storage@0.4.4

## 1.0.7

### Patch Changes

- @party-stack/expo-worker@0.1.1
    - @party-stack/ontology-backend@0.10.2
    - @party-stack/ontology-server@0.16.4
    - @party-stack/ontology-storage@0.5.3
    - @party-stack/runtime@0.7.8
    - @party-stack/sql-ontology-storage@0.4.3

## 1.0.6

### Patch Changes

- @party-stack/expo-worker@0.1.1
- @party-stack/ontology-backend@0.10.2
- @party-stack/ontology-server@0.16.3
- @party-stack/ontology-storage@0.5.3
- @party-stack/runtime@0.7.8
- @party-stack/sql-ontology-storage@0.4.3

## 1.0.5

### Patch Changes

- 973aee5: Require Effect 4.1.
- Updated dependencies [973aee5]
    - @party-stack/ontology-backend@0.10.1
    - @party-stack/ontology-server@0.16.2
    - @party-stack/ontology-storage@0.5.2
    - @party-stack/runtime@0.7.7
    - @party-stack/sql-ontology-storage@0.4.2
    - @party-stack/expo-worker@0.1.1

## 1.0.4

### Patch Changes

- Updated dependencies [e9a0909]
    - @party-stack/expo-worker@0.1.1

## 1.0.3

### Patch Changes

- Updated dependencies [74f7bc4]
- Updated dependencies [ff24734]
    - @party-stack/ontology-backend@0.10.0
    - @party-stack/ontology-storage@0.5.1
    - @party-stack/expo-worker@0.1.0
    - @party-stack/ontology-server@0.16.1
    - @party-stack/runtime@0.7.6
    - @party-stack/sql-ontology-storage@0.4.1

## 1.0.2

### Patch Changes

- ff7d0b8: Rename query functions to functions, so they no longer read as part of the query language.

    - The IR's `queryFunctionTypes` is now `functions`, and `QueryFunctionTypeDef` is `FunctionDef`. Regenerate generated ontology files.
    - `LiveOntology.queryFunctions` is now `LiveOntology.functions`.
    - The backend method `queryFunction` is now `executeFunction`, and the `QueryFunction` RPC is `ExecuteFunction`.
    - Policy rules for functions are `policy.functions`, and each names its function as `function` (was `queryFunctionType`). Encrypted-value targets name it the same way.
    - Generated ontology types list functions under `functions`, and helpers follow (`FunctionName`, `FunctionByName`).
    - The meta ontology's `QueryFunctionType` object type is now `Function` (`meta.objects.Function`). Its generated type is `Function`, exported from `@party-stack/ontology` as `MetaFunction`.

    Replicas keep their cached rows: the definition contract changes once, and the reset plan clears no object type. A meta replica refetches function definitions.

- Updated dependencies [404f0df]
- Updated dependencies [ff7d0b8]
    - @party-stack/ontology-storage@0.5.0
    - @party-stack/ontology-backend@0.9.0
    - @party-stack/ontology-server@0.16.0
    - @party-stack/sql-ontology-storage@0.4.0
    - @party-stack/runtime@0.7.5

## 1.0.1

### Patch Changes

- Updated dependencies [50f272b]
    - @party-stack/ontology-storage@0.4.5
    - @party-stack/ontology-backend@0.8.4
    - @party-stack/ontology-server@0.15.4
    - @party-stack/sql-ontology-storage@0.3.7
    - @party-stack/runtime@0.7.4

## 1.0.0

### Minor Changes

- f72f140: Open existing Expo replicas using the Effect React Native SQLite adapter and OP-SQLite. Add a scoped Hermes worker with headless Expo module registration and Metro support for embedded bundles and Expo Updates.

    Start a dedicated worker with `new ExpoWorker(new URL("./issues.worker.ts", import.meta.url))`. Import `workerClient` and `serveOntologyWorker` from `@party-stack/expo-runtime/worker`.

    Serve ontology RPCs from a dedicated Expo replica worker and connect memory views through a scoped worker client. The integration acquires the durable owner before opening the server.

    Generalize the TanStack patch CLI as `@party-stack/dependency-patches`. The default group configures TanStack DB. The `op-sqlite` group configures runtime-scoped SQLite bindings. The Expo worker package provides its own iOS and Android hosts and Metro integration.

    Make the ontology collection persistence callback compatible with Expo SDK 57’s default Hermes Babel transform.

### Patch Changes

- Updated dependencies [f72f140]
    - @party-stack/expo-worker@0.1.0

## 0.7.3

### Patch Changes

- Updated dependencies [87b9e57]
    - @party-stack/ontology-storage@0.4.4
    - @party-stack/sql-ontology-storage@0.3.6
    - @party-stack/runtime@0.7.3

## 0.7.2

### Patch Changes

- 96eccdb: SQLite writes a `putMany` batch in a few statements instead of two or more per row.

    Each row of a batch took its own `INSERT`, and each unique index a `SELECT` per row to check its value was free. Installing ~3k loaded objects made ~9.5k statements (the rows, their retention records, and the primary-key probes); on a phone every statement is a native call that is prepared on its own, and they took most of the install.

    Drivers may now implement `putMany` (several rows in one request) and `owners` (which rows hold any of a list of unique values). When a batch has distinct keys, claims each unique value once, and no other stored row owns one of them, the rows go in multi-row inserts and each unique index is checked with one query per batch. Any other batch is written row by row as before, so conflicts are reported exactly as they were. SQLite implements both; PostgreSQL keeps per-row writes under its coordination locks.

    How much one statement carries is set by the new `maxParameters` option of the SQL tables (`make({ maxParameters })`). It defaults to 96 bound parameters (24 rows an insert), which every supported engine accepts. The Expo and Node runtimes set 900, so a replica's 128-row page is one insert: the same install makes about 500 statements, 48 of them inserts.

- Updated dependencies [d3ac301]
- Updated dependencies [d08dd62]
- Updated dependencies [a4219bc]
- Updated dependencies [96eccdb]
- Updated dependencies [146a569]
    - @party-stack/ontology-storage@0.4.3
    - @party-stack/sql-ontology-storage@0.3.5
    - @party-stack/runtime@0.7.2

## 0.7.1

### Patch Changes

- Updated dependencies [b2c7d07]
- Updated dependencies [6bf1653]
    - @party-stack/sql-ontology-storage@0.3.4
    - @party-stack/ontology-storage@0.4.2
    - @party-stack/runtime@0.7.1

## 0.7.0

### Minor Changes

- a8e5856: Keep definition hashes stable, report why a definition cannot load, and compare values through the value codec.

    - Copying a definition no longer turns its literal values (such as a `Temporal.PlainDate` default) into empty objects. A route's `meta` resource served such a copy, so a client that read the definition back from it could never match the described hash and kept describing the route again. `cloneDefinition` copies a definition's structure and keeps its values.
    - Definition and contract hashes ignore the order of named fields: struct fields wherever a definition declares types, object type properties, and action and query function parameters. A provider that lists them in a different order on each request (Foundry does, for struct parameters) no longer changes the definition between pulls, which made replicas report a changed definition and views go stale. The definition keeps the provider's order for display.
    - A dynamic definition whose metadata never synced, and cannot sync because the connection needs sign-in, is not active, or the device is offline, now fails with `Unauthenticated` or `Unavailable` saying so, instead of reporting malformed metadata. A definition source that throws fails the open instead of leaving it waiting.
    - Pulled definitions that are omitted are logged with the reason, and type mismatches name both types ("is a string, but the property is a geopoint").
    - Connect retries an interrupted token refresh with the saved refresh token instead of asking for a sign-in. A refresh that times out, cannot reach the provider (offline, or a connection dropped while the device slept), or whose new credentials cannot be verified keeps the session for a later attempt. Only a provider's rejection asks for a sign-in.
    - A connection that needs a sign-in records why in its new `statusReason` property (for example "The provider rejected the saved credentials (invalid_grant).") and logs it, and the connection's `needs-auth` state carries it as `error`. Connect's storage moves to version 4 and imports version 3 records unchanged.
    - Foundry submission criteria compare a draft's values in Foundry's form (a date is `"2026-11-20"`); a value that is not plain data leaves its criterion unknown instead of comparing it field by field.
    - A retained replica bootstrap matches its context whatever order the app wrote the context's fields in, so it reopens offline. Endpoint, record and delivery-selection identities go through the value codec, so dates, bigints, maps, sets and `undefined` are kept distinct.
    - Networks and links. A runtime reports the device's links (`links`: each with its `kind` such as Wi-Fi or cellular, whether it is `available`, the `networks` it reaches, and whether it is `metered` or the user `prefersReducedData`), replacing `connectivity`. Web reports `navigator.onLine` with the kind and Save-Data preference the browser exposes; Expo reports NetInfo's connection with its kind and whether it is metered. Both report their connection as reaching `"internet"`; a deployment on a private network says which network its links reach instead. A backend names the networks it is on (`OntologyBackendService.networks`, default `["internet"]`), and its replica syncs while a link reaching one of them is available; a network no link reaches counts as available. In-process, worker and message-port clients are on none, so views of a server on the same device keep syncing when the device reports it is offline (for example, a sign-in completed in the app now shows immediately).
    - The `pins` resource is now the `system` resource, serving the endpoint's system ontology (`systemOntology`): its downloads (`Pin`) and one `Replica` row with the status of the replica the view's data syncs through (reachable, sign-in, last sync, definition). `LiveOntology.system` exposes it as collections (`system.objects.Pin`, `system.objects.Replica`, `system.actions.updatePins`; `pins` stays as the convenience API), and `useReplicaStatus()` in ontology-react reads the `Replica` row, suspending until it has loaded. `OntologyClient.pinBackend` is `systemBackend`, the description's `pins` flag is `system`, and the `Pins` authorization operation is `System`. Downloads saved under the earlier pin-only storage move on first open.

### Patch Changes

- Updated dependencies [a8e5856]
    - @party-stack/ontology-storage@0.4.1
    - @party-stack/runtime@0.7.0
    - @party-stack/sql-ontology-storage@0.3.3

## 0.6.3

### Patch Changes

- Updated dependencies [babd85a]
    - @party-stack/ontology-storage@0.4.0
    - @party-stack/sql-ontology-storage@0.3.2
    - @party-stack/runtime@0.6.3

## 0.6.2

### Patch Changes

- @party-stack/ontology-storage@0.3.1
- @party-stack/sql-ontology-storage@0.3.1
- @party-stack/runtime@0.6.2

## 0.6.1

### Patch Changes

- Updated dependencies [bba940a]
- Updated dependencies [400f04c]
    - @party-stack/ontology-storage@0.3.0
    - @party-stack/sql-ontology-storage@0.3.0
    - @party-stack/runtime@0.6.1

## 0.6.0

### Minor Changes

- cc43c56: Runtimes can provide device location. `Runtime.geolocation` (and `Runtimes.geolocation`)
  reads positions with the web API's options and fails with a `GeolocationError` whose
  `reason` is `PermissionDenied`, `PositionUnavailable` or `Timeout`
  (`geolocationErrorCode` maps a reason to the web API's numeric code).

    - **web-runtime** provides it over `navigator.geolocation` where available. Unknown
      error codes fail as `PositionUnavailable` rather than leaving a read pending.
    - **expo-runtime** provides it through expo-location, now a dependency: permission is
      requested on first use, and a recent last-known fix is used when no fresh one is
      available. Pass `geolocation: false` to leave it out. The config plugin adds only the
      foreground "when in use" purpose string; `locationPermission` replaces or omits it.

### Patch Changes

- 403708c: Fix native Expo sign-in, startup responsiveness and replica action helpers.

    - Connect accepts a native app's custom-scheme OAuth redirect when it exactly
      matches the trusted OAuth application registration. Provider endpoints keep
      the HTTPS/localhost policy; unsafe schemes and unregistered redirects are
      rejected. Callbacks now compare scheme, host and path explicitly, since
      `URL.origin` is `"null"` for custom schemes.
    - The Expo polyfill runs React Native immediates in short time slices. React
      Native implements `setImmediate` with microtasks, so Effect fibers never
      yielded to the event loop and long ontology work starved rendering and timers.
    - The Expo polyfill adds `AbortSignal.prototype.throwIfAborted` and tags React
      Native's global `Response` prototype, so Expo fetch responses interoperate with
      OAuth token handling.
    - `configureNativeSha256` lets platform runtimes provide SHA-256 for bounded
      content digests; the Expo runtime uses Expo Crypto.
    - Managed replica routes resolve action parameters with the replica when the
      provider backend has no resolver, matching the advertised capability.

- Updated dependencies [b9eb3bd]
- Updated dependencies [403708c]
- Updated dependencies [dfefbac]
- Updated dependencies [40a3627]
- Updated dependencies [cc43c56]
    - @party-stack/ontology-storage@0.2.2
    - @party-stack/sql-ontology-storage@0.2.2
    - @party-stack/runtime@0.6.0

## 0.5.1

### Patch Changes

- @party-stack/ontology-storage@0.2.1
- @party-stack/sql-ontology-storage@0.2.1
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
- Updated dependencies [9298a20]
- Updated dependencies [92480df]
- Updated dependencies [99f5c47]
    - @party-stack/sql-ontology-storage@0.2.0
    - @party-stack/ontology-storage@0.2.0
    - @party-stack/runtime@0.5.0

## 0.4.2

### Patch Changes

- 4823958: Align Expo runtime dependencies on SDK 57 and provide a required Expo Blob/File polyfill. Hash Expo storage names, and verify idempotent cleanup closes SQLite before deletion.

    Expose optional awaitable collection refresh utilities and implement full Foundry snapshot refresh, preserving subscriptions and propagating failures. Use fresh committed snapshots for operation acknowledgement when edit history is unavailable.

    Upgrade TanStack DB and integrations to their latest releases and adapt persistence adapters and coordination to explicit storage targets.

- Updated dependencies [4823958]
    - @party-stack/runtime@0.4.2

## 0.4.1

### Patch Changes

- bf65731: Migrate workspace builds and checks to Vite+ and TypeScript 7, with shared library and TanStack Start configuration packages. Preserve unbundled ESM library outputs and declarations, enable React Compiler for Start apps, and update React Table to v9.

    Clean up lint findings across packages, fix HTTP header normalization, enable automatic indexing for local collections, and migrate Devtools live queries to the current TanStack DB API. Ontology generation no longer depends on Prettier; generated files retain their existing header and can be formatted by the consuming project.

    Update the Vite React plugins and their React Compiler integration, and test React libraries and example apps against React 19.3.

- Updated dependencies [bf65731]
    - @party-stack/coordination@0.3.1
    - @party-stack/runtime@0.4.1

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
    - @party-stack/coordination@0.3.0
    - @party-stack/runtime@0.4.0

## 0.3.7

### Patch Changes

- d1a1805: Upgrade the TanStack DB ecosystem, including DB 0.9.2, React DB 0.4.1, query DB collection 1.2.15, and SQLite persistence 0.2.23. Foundry and remote subset loads now propagate cancellation without sharing abortable transports.
- Updated dependencies [d1a1805]
    - @party-stack/runtime@0.3.7

## 0.3.6

### Patch Changes

- 316b641: Downgrade TanStack DB and its adapters to the versions used by the working Streamline development environment.
- Updated dependencies [316b641]
    - @party-stack/runtime@0.3.6

## 0.3.5

### Patch Changes

- 6e2e337: downgrade db deps
- Updated dependencies [6e2e337]
    - @party-stack/runtime@0.3.5

## 0.3.4

### Patch Changes

- cd0b360: improve salesforce integration, fix outbox settlement + handle missing pks
- Updated dependencies [cd0b360]
    - @party-stack/runtime@0.3.4

## 0.3.3

### Patch Changes

- 81d897a: update db deps + start handling contains pushdown in foundry
- Updated dependencies [81d897a]
    - @party-stack/runtime@0.3.3

## 0.3.2

### Patch Changes

- Updated dependencies [52d8adc]
    - @party-stack/runtime@0.3.2

## 0.3.1

### Patch Changes

- 45bcf88: upgrade tanstack db deps
- Updated dependencies [45bcf88]
    - @party-stack/runtime@0.3.1

## 0.3.0

### Minor Changes

- 33f6858: auth + connections

### Patch Changes

- Updated dependencies [33f6858]
    - @party-stack/runtime@0.3.0

## 0.2.0

### Minor Changes

- 803610f: the big revamp

### Patch Changes

- Updated dependencies [803610f]
    - @party-stack/coordination@0.2.0
    - @party-stack/runtime@0.2.0
