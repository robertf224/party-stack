# @party-stack/better-auth

## 0.6.3

### Patch Changes

- Updated dependencies [42bc399]
- Updated dependencies [4c8c912]
- Updated dependencies [4dc0dce]
- Updated dependencies [4dc0dce]
- Updated dependencies [1d51d10]
    - @party-stack/ontology-spec@0.11.0
    - @party-stack/ontology-backend@0.11.0
    - @party-stack/runtime@0.8.0
    - @party-stack/ontology-storage@0.7.0
    - @party-stack/connect@0.6.0

## 0.6.2

### Patch Changes

- Updated dependencies [549dba5]
- Updated dependencies [549dba5]
    - @party-stack/ontology-storage@0.6.1
    - @party-stack/ontology-spec@0.10.1
    - @party-stack/connect@0.5.4
    - @party-stack/ontology-backend@0.10.6
    - @party-stack/runtime@0.7.11

## 0.6.1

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
    - @party-stack/runtime@0.7.10

## 0.6.0

### Minor Changes

- 67af9f5: Move to TanStack DB and React DB 1.0.0-rc.1.8. The peer dependencies now require that exact release, and `@party-stack/dependency-patches` ships its patches ported to it: run `dependency-patches setup` again after upgrading. The patches change nothing in behavior: exact ordered windows (`sync.supportsOrderedWindow`), `DbClient.collection` row types on TypeScript 7.1, synchronous Suspense readiness and initial-load retries. rc.1.6 through rc.1.8 fix ordered-window repairs that issued an extra request after their ordering changed, revalidate an ordered prefix when a retired request deletes one of its rows, and batch ordered cold loads. `@party-stack/db-fragments` adapts its list adapter to rc.1.8: DB now records an include wrapper's runtime when it constructs the wrapper, and its published build shortens the internal names of an include route's fields, which the adapter now reads by the route's shape. `@party-stack/ontology-devtools` finds a live query's source collections through DB's public `IR.collectCollectionSources`, because the published build renames the private method it used.

### Patch Changes

- Updated dependencies [47380d7]
    - @party-stack/ontology-backend@0.10.4
    - @party-stack/connect@0.5.2

## 0.5.17

### Patch Changes

- 125cee3: Declare `sideEffects` in package.json, so bundlers can drop the modules an app imports but doesn't use. `@party-stack/design-system` lists its CSS.
- Updated dependencies [125cee3]
    - @party-stack/connect@0.5.1
    - @party-stack/ontology-backend@0.10.3
    - @party-stack/ontology-spec@0.9.1
    - @party-stack/ontology-storage@0.5.4
    - @party-stack/runtime@0.7.9

## 0.5.16

### Patch Changes

- Updated dependencies [64cdb0b]
    - @party-stack/connect@0.5.0
    - @party-stack/ontology-backend@0.10.2
    - @party-stack/ontology-spec@0.9.0
    - @party-stack/ontology-storage@0.5.3
    - @party-stack/runtime@0.7.8

## 0.5.15

### Patch Changes

- Updated dependencies [38c2ef4]
- Updated dependencies [9724f3f]
    - @party-stack/ontology-spec@0.9.0
    - @party-stack/connect@0.4.12
    - @party-stack/ontology-backend@0.10.2
    - @party-stack/ontology-storage@0.5.3
    - @party-stack/runtime@0.7.8

## 0.5.14

### Patch Changes

- 973aee5: Require Effect 4.1.
- Updated dependencies [973aee5]
    - @party-stack/connect@0.4.11
    - @party-stack/ontology-backend@0.10.1
    - @party-stack/ontology-spec@0.8.1
    - @party-stack/ontology-storage@0.5.2
    - @party-stack/runtime@0.7.7

## 0.5.13

### Patch Changes

- Updated dependencies [74f7bc4]
- Updated dependencies [ff24734]
- Updated dependencies [c566a0f]
    - @party-stack/ontology-backend@0.10.0
    - @party-stack/ontology-storage@0.5.1
    - @party-stack/ontology-spec@0.8.0
    - @party-stack/connect@0.4.10
    - @party-stack/runtime@0.7.6

## 0.5.12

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
- Updated dependencies [db0983d]
    - @party-stack/ontology-spec@0.7.0
    - @party-stack/ontology-storage@0.5.0
    - @party-stack/ontology-backend@0.9.0
    - @party-stack/connect@0.4.9
    - @party-stack/runtime@0.7.5

## 0.5.11

### Patch Changes

- Updated dependencies [50f272b]
    - @party-stack/ontology-spec@0.6.0
    - @party-stack/ontology-storage@0.4.5
    - @party-stack/ontology-backend@0.8.4
    - @party-stack/connect@0.4.8
    - @party-stack/runtime@0.7.4

## 0.5.10

### Patch Changes

- Updated dependencies [23654df]
- Updated dependencies [87b9e57]
    - @party-stack/ontology-backend@0.8.3
    - @party-stack/ontology-storage@0.4.4
    - @party-stack/ontology-spec@0.5.3
    - @party-stack/connect@0.4.7
    - @party-stack/runtime@0.7.3

## 0.5.9

### Patch Changes

- Updated dependencies [e39bc5b]
- Updated dependencies [d3ac301]
- Updated dependencies [70a53a9]
- Updated dependencies [d08dd62]
- Updated dependencies [a4219bc]
- Updated dependencies [96eccdb]
- Updated dependencies [146a569]
    - @party-stack/ontology-backend@0.8.2
    - @party-stack/ontology-storage@0.4.3
    - @party-stack/connect@0.4.6
    - @party-stack/runtime@0.7.2

## 0.5.8

### Patch Changes

- Updated dependencies [b2c7d07]
- Updated dependencies [6bf1653]
- Updated dependencies [3f602c2]
    - @party-stack/ontology-storage@0.4.2
    - @party-stack/ontology-spec@0.5.2
    - @party-stack/connect@0.4.5
    - @party-stack/ontology-backend@0.8.1
    - @party-stack/runtime@0.7.1

## 0.5.7

### Patch Changes

- Updated dependencies [42fe34d]
- Updated dependencies [a487c50]
    - @party-stack/ontology-backend@0.8.0
    - @party-stack/connect@0.4.4

## 0.5.6

### Patch Changes

- Updated dependencies [a8e5856]
    - @party-stack/ontology-spec@0.5.1
    - @party-stack/ontology-storage@0.4.1
    - @party-stack/ontology-backend@0.7.0
    - @party-stack/runtime@0.7.0
    - @party-stack/connect@0.4.3

## 0.5.5

### Patch Changes

- Updated dependencies [babd85a]
    - @party-stack/ontology-spec@0.5.0
    - @party-stack/ontology-backend@0.6.0
    - @party-stack/ontology-storage@0.4.0
    - @party-stack/connect@0.4.2
    - @party-stack/runtime@0.6.3

## 0.5.4

### Patch Changes

- Updated dependencies [0f3d26a]
    - @party-stack/ontology-backend@0.5.0
    - @party-stack/connect@0.4.1

## 0.5.3

### Patch Changes

- Updated dependencies [94fe53b]
- Updated dependencies [eabf393]
    - @party-stack/connect@0.4.0
    - @party-stack/ontology-backend@0.4.0

## 0.5.2

### Patch Changes

- Updated dependencies [d83db65]
    - @party-stack/ontology-spec@0.4.0
    - @party-stack/connect@0.3.3
    - @party-stack/ontology-backend@0.3.2
    - @party-stack/ontology-storage@0.3.1
    - @party-stack/runtime@0.6.2

## 0.5.1

### Patch Changes

- Updated dependencies [7f13a4d]
    - @party-stack/ontology-backend@0.3.1
    - @party-stack/connect@0.3.2

## 0.5.0

### Minor Changes

- 400f04c: **Breaking:** storage filters are now ontology-spec expressions. `Query.where` is a spec `Expression` from a validated subset over the `row` binding (`rowBinding`): row fields (`getAt` paths), literals, `length` of a field, eq/ne/lt/lte/gt/gte, `in` with a literal list, `contains`, `like`/`ilike`, and/or/not. The separate `Predicate` AST (`{ op, left, right }`) and its `Operand` type are removed; use the `Filter` type. The `eq`, `inArray`, `and`, … helpers keep their signatures and now build spec expressions, and `filterOperand`, `filterField`, `inValues`, `rebindFilter` and `mapFilterFields` read or rewrite them. `isEmpty` is removed: use `eq(length(field("tags")), 0)`, which also matches a missing list.

    Spec `length` now lowers to storage `length` for any comparison and bound, on list and string fields, instead of only as an emptiness test rewritten to `isEmpty`. A list with a size index answers every `length` comparison from that index in memory, IndexedDB and SQL storage. Without one, SQL storage compiles an emptiness test (`= 0`, `> 0`, …) from the list's multi-entry projection with `json_array_length`, and memory and IndexedDB storage evaluate `length` on rows; string lengths are always evaluated on rows. Foundry sends `length(array) == 0` (and `< 1`, `<= 0`) as `isNull`, and `> 0` (`>= 1`) as its negation, both exact.

    `compileObjectSubset` now validates and normalizes a subset's filter into the storage subset instead of translating it, and `objectSubset` and policy planning embed storage filters back into spec subsets by renaming the binding. Replicas drop persisted coverage and action-retention records whose filters predate this format when they open.

### Patch Changes

- bba940a: Fix demand failing with "Index values must be queryable scalars" when a filter checks a list property for a missing value (for example `isUndefined(token.allowedFormIds)`). Since 0.2.2, such checks pushed down exactly, and lazy query indexes then requested a scalar index on the list. `indexesForQuery(query, ir, objectType)` now takes the object type and fits each index to the property: a scalar index for a scalar (missing-value checks included), an element index for `contains`, and a size index for a list. It never requests a scalar index for a list or struct.

    New list size indexes (`{ name, field, size: true }`) key each row once by its list's element count, and a missing list by the missing value. One index answers a list's `isUndefined`, `ne(list, undefined)` and every `length` comparison, in memory, IndexedDB and SQL storage, instead of scanning rows. The planner also negates comparisons under `not`, so `not(isUndefined(list))` uses the same index.

- Updated dependencies [bba940a]
- Updated dependencies [400f04c]
    - @party-stack/ontology-storage@0.3.0
    - @party-stack/ontology-backend@0.3.0
    - @party-stack/connect@0.3.1
    - @party-stack/runtime@0.6.1

## 0.4.2

### Patch Changes

- b9eb3bd: Missing-value and empty-list checks push down exactly instead of forcing query-result demand. `isUndefined`/`isNull` work on every field type, including lists and structs. The query language gains a `length` expression (lists and strings; a missing value has length 0, as in TanStack DB), and TanStack's `length(list)` passes through to it. Storage accepts `length` only as an emptiness test (`length(list)` compared with 0 or 1), which it lowers to "missing or empty" with a new `isEmpty` predicate; other uses still need query-result demand.

    Foundry filters were checked against the search API and corrected: `like`/`ilike` no longer sends term searches that dropped rows for substrings inside words, or leading wildcards that failed with a server error; a pattern that starts with a word is sent as a token-prefix wildcard. Ranges, `ne` and negations of exact filters are now sent exactly, and on arrays `isNull` answers "missing or empty".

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
    - @party-stack/ontology-backend@0.2.2
    - @party-stack/runtime@0.6.0

## 0.4.1

### Patch Changes

- Updated dependencies [501b4a5]
    - @party-stack/ontology-spec@0.3.0
    - @party-stack/connect@0.2.1
    - @party-stack/ontology-backend@0.2.1
    - @party-stack/ontology-storage@0.2.1
    - @party-stack/runtime@0.5.1

## 0.4.0

### Minor Changes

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
    - @party-stack/ontology-backend@0.2.0
    - @party-stack/ontology-storage@0.2.0
    - @party-stack/runtime@0.5.0
    - @party-stack/connect@0.2.0
    - @party-stack/ontology-spec@0.2.0

## 0.3.2

### Patch Changes

- 4823958: Align Expo runtime dependencies on SDK 57 and provide a required Expo Blob/File polyfill. Hash Expo storage names, and verify idempotent cleanup closes SQLite before deletion.

    Expose optional awaitable collection refresh utilities and implement full Foundry snapshot refresh, preserving subscriptions and propagating failures. Use fresh committed snapshots for operation acknowledgement when edit history is unavailable.

    Upgrade TanStack DB and integrations to their latest releases and adapt persistence adapters and coordination to explicit storage targets.

- Updated dependencies [4823958]
    - @party-stack/connections@0.3.2

## 0.3.1

### Patch Changes

- bf65731: Migrate workspace builds and checks to Vite+ and TypeScript 7, with shared library and TanStack Start configuration packages. Preserve unbundled ESM library outputs and declarations, enable React Compiler for Start apps, and update React Table to v9.

    Clean up lint findings across packages, fix HTTP header normalization, enable automatic indexing for local collections, and migrate Devtools live queries to the current TanStack DB API. Ontology generation no longer depends on Prettier; generated files retain their existing header and can be formatted by the consuming project.

    Update the Vite React plugins and their React Compiler integration, and test React libraries and example apps against React 19.3.

- Updated dependencies [bf65731]
    - @party-stack/connections@0.3.1
    - @party-stack/errors@0.2.1

## 0.3.0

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

## 0.2.7

### Patch Changes

- d1a1805: Upgrade the TanStack DB ecosystem, including DB 0.9.2, React DB 0.4.1, query DB collection 1.2.15, and SQLite persistence 0.2.23. Foundry and remote subset loads now propagate cancellation without sharing abortable transports.
- Updated dependencies [d1a1805]
    - @party-stack/connections@0.2.7

## 0.2.6

### Patch Changes

- 316b641: Downgrade TanStack DB and its adapters to the versions used by the working Streamline development environment.
- Updated dependencies [316b641]
    - @party-stack/connections@0.2.6

## 0.2.5

### Patch Changes

- 6e2e337: downgrade db deps
- Updated dependencies [6e2e337]
    - @party-stack/connections@0.2.5

## 0.2.4

### Patch Changes

- cd0b360: improve salesforce integration, fix outbox settlement + handle missing pks
- Updated dependencies [cd0b360]
    - @party-stack/connections@0.2.4

## 0.2.3

### Patch Changes

- 81d897a: update db deps + start handling contains pushdown in foundry
- Updated dependencies [81d897a]
    - @party-stack/connections@0.2.3

## 0.2.2

### Patch Changes

- @party-stack/connections@0.2.2

## 0.2.1

### Patch Changes

- 45bcf88: upgrade tanstack db deps
- Updated dependencies [45bcf88]
    - @party-stack/connections@0.2.1

## 0.2.0

### Minor Changes

- 33f6858: auth + connections

### Patch Changes

- Updated dependencies [33f6858]
    - @party-stack/connections@0.2.0
    - @party-stack/errors@0.2.0
