# @party-stack/dependency-patches

## 0.4.1

### Patch Changes

- 9a54842: A backslash in a LIKE or ILIKE pattern makes the character after it literal: `50\%%` matches values that start with "50%", and `a\_b` matches only "a_b". Before, `%` and `_` were always wildcards and a backslash was an ordinary character, so a search could not match those characters literally. `escapeLike(text)`, exported from `@party-stack/ontology-spec/query` and `@party-stack/ontology-storage`, turns typed text into a pattern that matches it as typed.

    Every evaluator agrees: the reference evaluator, storage's matcher and index planner, the SQLite and PostgreSQL stores, the DuckDB compiler (`ESCAPE '\'`), and TanStack DB through the dependency patch. The Foundry adapter unescapes a pattern's literal start before sending it as an equality or a string range. Salesforce metadata search uses the shared matcher. Better Auth escapes the values in its `contains`, `starts_with`, `ends_with` and case-insensitive equality filters, so they no longer fall back to local filtering when a value holds `%` or `_`. Devtools no longer highlights escaped characters as wildcards.

    A pattern that relied on a backslash being literal must now double it: `a\\b`.

- 9a54842: The React DB patch releases a Suspense query that a component moved on from before it was ever ready, such as a search the next keystroke replaced, unless another component still renders it. Its load is cancelled at once, instead of running to the end and holding its demand for another 5 s. A component also keeps the query it last showed while a deferred render of a newer one is pending, instead of compiling it again.

## 0.4.0

### Minor Changes

- 67af9f5: Move to TanStack DB and React DB 1.0.0-rc.1.8. The peer dependencies now require that exact release, and `@party-stack/dependency-patches` ships its patches ported to it: run `dependency-patches setup` again after upgrading. The patches change nothing in behavior: exact ordered windows (`sync.supportsOrderedWindow`), `DbClient.collection` row types on TypeScript 7.1, synchronous Suspense readiness and initial-load retries. rc.1.6 through rc.1.8 fix ordered-window repairs that issued an extra request after their ordering changed, revalidate an ordered prefix when a retired request deletes one of its rows, and batch ordered cold loads. `@party-stack/db-fragments` adapts its list adapter to rc.1.8: DB now records an include wrapper's runtime when it constructs the wrapper, and its published build shortens the internal names of an include route's fields, which the adapter now reads by the route's shape. `@party-stack/ontology-devtools` finds a live query's source collections through DB's public `IR.collectCollectionSources`, because the published build renames the private method it used.

## 0.3.2

### Patch Changes

- 973aee5: Require Effect 4.1.

## 0.3.1

### Patch Changes

- 4d8f235: Patch `@tanstack/db`'s `DbClient.collection` overloads so TypeScript 7.1 keeps the row type of descriptors without a schema instead of typing their rows as `never`.

## 0.3.0

### Minor Changes

- f72f140: Open existing Expo replicas using the Effect React Native SQLite adapter and OP-SQLite. Add a scoped Hermes worker with headless Expo module registration and Metro support for embedded bundles and Expo Updates.

    Start a dedicated worker with `new ExpoWorker(new URL("./issues.worker.ts", import.meta.url))`. Import `workerClient` and `serveOntologyWorker` from `@party-stack/expo-runtime/worker`.

    Serve ontology RPCs from a dedicated Expo replica worker and connect memory views through a scoped worker client. The integration acquires the durable owner before opening the server.

    Generalize the TanStack patch CLI as `@party-stack/dependency-patches`. The default group configures TanStack DB. The `op-sqlite` group configures runtime-scoped SQLite bindings. The Expo worker package provides its own iOS and Android hosts and Metro integration.

    Make the ontology collection persistence callback compatible with Expo SDK 57’s default Hermes Babel transform.

## 0.2.1

### Patch Changes

- a497446: A limited list no longer has to end its order with the primary key to load only its window.
  TanStack DB already breaks ties by key in a query's results; the DB patch now does the same in
  an exact window's comparator, and the collection appends the primary key, ascending, to the
  order it sends the replica. In development, a limited list that still loads every matching row
  says why, once per object type and reason.

## 0.2.0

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
