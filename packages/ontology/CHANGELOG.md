# @party-stack/ontology

## 0.30.0

### Minor Changes

- 42bc399: Pass a `File`, `Blob` or reusable handle to a function's attachment parameters, including list elements and struct fields. Function inputs share action validation and multipart HTTP transport. Workers stream uploads with the call. Use the `functionParameter` target to stage a reusable file when the parameter has one attachment type. Regenerate ontology types to use the new input signatures. Function calls accept an optional abort signal.

    Backends can consume byte sources in the optional third argument to `executeFunction`. Foundry queries receive attachment IDs or media references and can reuse IDs from action receipts. Use separate handles for attachment and media fields. Foundry doesn't yet encode attachments inside unions or results.

- 1d51d10: Use makeOwnedBackend from /owned with a Runtime in scope. This replaces the storage constructor and removes the /storage entry point. Replace makeStorageOntologyBackend with makeOwnedBackend({ ir, ...adaptSdkHandlers({ ir, mutators, functions }) }). Omit the adapter for declarative actions. Start the scheduler once after installing all sources. Owned GC keeps its progress across restarts.

    SQLite storage now exposes its byte service for runtime construction. Supply a runtime to low-level Connect store and backend constructors in place of Tables.

    Use hasAttachments from ontology-spec/utils to skip blob root queries for object types without attachments. This keeps independent PostgreSQL writes concurrent.

### Patch Changes

- Updated dependencies [42bc399]
- Updated dependencies [4c8c912]
- Updated dependencies [4dc0dce]
- Updated dependencies [4dc0dce]
- Updated dependencies [1d51d10]
    - @party-stack/ontology-spec@0.11.0
    - @party-stack/ontology-backend@0.11.0
    - @party-stack/ontology-replica@0.12.0
    - @party-stack/ontology-server@0.17.0
    - @party-stack/runtime@0.8.0
    - @party-stack/ontology-storage@0.7.0
    - @party-stack/connect@0.6.0
    - @party-stack/sql-ontology-storage@0.5.0
    - @party-stack/node-runtime@0.4.18

## 0.29.2

### Patch Changes

- Updated dependencies [549dba5]
- Updated dependencies [549dba5]
    - @party-stack/ontology-storage@0.6.1
    - @party-stack/ontology-spec@0.10.1
    - @party-stack/connect@0.5.4
    - @party-stack/node-runtime@0.4.17
    - @party-stack/ontology-backend@0.10.6
    - @party-stack/ontology-replica@0.11.1
    - @party-stack/ontology-server@0.16.8
    - @party-stack/runtime@0.7.11
    - @party-stack/sql-ontology-storage@0.4.6

## 0.29.1

### Patch Changes

- Updated dependencies [9a54842]
- Updated dependencies [9a54842]
- Updated dependencies [a61a310]
- Updated dependencies [9a54842]
- Updated dependencies [d92dccf]
- Updated dependencies [9a54842]
- Updated dependencies [9a54842]
- Updated dependencies [9a54842]
- Updated dependencies [9a54842]
- Updated dependencies [9a54842]
    - @party-stack/connect@0.5.3
    - @party-stack/ontology-replica@0.11.0
    - @party-stack/ontology-storage@0.6.0
    - @party-stack/ontology-spec@0.10.0
    - @party-stack/sql-ontology-storage@0.4.5
    - @party-stack/ontology-backend@0.10.5
    - @party-stack/ontology-server@0.16.7
    - @party-stack/node-runtime@0.4.16
    - @party-stack/runtime@0.7.10

## 0.29.0

### Minor Changes

- 8d41be5: A replica's TanStack DB collections now mirror the replica. Each collection holds every row the replica makes visible for its object type, predictions included, and applies the replica's changes as they happen, deletions by garbage collection included. A query's `loadSubset` acquires the matching replica demand and resolves once the replica's coverage proves it and the mirror has caught up to that point; `unloadSubset` releases the demand. Which rows exist is now decided only by the replica: releasing a query no longer removes rows from the collection, and a collection can show cached rows the replica still holds. The per-query observation sharing that rebuilt this membership inside the collection is removed.
- 67af9f5: Move to TanStack DB and React DB 1.0.0-rc.1.8. The peer dependencies now require that exact release, and `@party-stack/dependency-patches` ships its patches ported to it: run `dependency-patches setup` again after upgrading. The patches change nothing in behavior: exact ordered windows (`sync.supportsOrderedWindow`), `DbClient.collection` row types on TypeScript 7.1, synchronous Suspense readiness and initial-load retries. rc.1.6 through rc.1.8 fix ordered-window repairs that issued an extra request after their ordering changed, revalidate an ordered prefix when a retired request deletes one of its rows, and batch ordered cold loads. `@party-stack/db-fragments` adapts its list adapter to rc.1.8: DB now records an include wrapper's runtime when it constructs the wrapper, and its published build shortens the internal names of an include route's fields, which the adapter now reads by the route's shape. `@party-stack/ontology-devtools` finds a live query's source collections through DB's public `IR.collectCollectionSources`, because the published build renames the private method it used.

### Patch Changes

- Updated dependencies [47380d7]
- Updated dependencies [573d0b8]
- Updated dependencies [df4c276]
    - @party-stack/ontology-backend@0.10.4
    - @party-stack/ontology-replica@0.10.0
    - @party-stack/connect@0.5.2
    - @party-stack/ontology-server@0.16.6
    - @party-stack/sql-ontology-storage@0.4.4

## 0.28.4

### Patch Changes

- 125cee3: Declare `sideEffects` in package.json, so bundlers can drop the modules an app imports but doesn't use. `@party-stack/design-system` lists its CSS.
- Updated dependencies [125cee3]
    - @party-stack/connect@0.5.1
    - @party-stack/node-runtime@0.4.15
    - @party-stack/ontology-backend@0.10.3
    - @party-stack/ontology-replica@0.9.5
    - @party-stack/ontology-server@0.16.5
    - @party-stack/ontology-spec@0.9.1
    - @party-stack/ontology-storage@0.5.4
    - @party-stack/runtime@0.7.9
    - @party-stack/sql-ontology-storage@0.4.4

## 0.28.3

### Patch Changes

- Updated dependencies [64cdb0b]
    - @party-stack/connect@0.5.0
    - @party-stack/node-runtime@0.4.14
    - @party-stack/ontology-backend@0.10.2
    - @party-stack/ontology-replica@0.9.4
    - @party-stack/ontology-server@0.16.4
    - @party-stack/ontology-spec@0.9.0
    - @party-stack/ontology-storage@0.5.3
    - @party-stack/runtime@0.7.8
    - @party-stack/sql-ontology-storage@0.4.3

## 0.28.2

### Patch Changes

- 38c2ef4: Drop the `@bobbyfidz/panic` dependency. Failed checks throw the same errors as before.
- Updated dependencies [38c2ef4]
- Updated dependencies [9724f3f]
    - @party-stack/ontology-spec@0.9.0
    - @party-stack/connect@0.4.12
    - @party-stack/node-runtime@0.4.14
    - @party-stack/ontology-backend@0.10.2
    - @party-stack/ontology-replica@0.9.3
    - @party-stack/ontology-server@0.16.3
    - @party-stack/ontology-storage@0.5.3
    - @party-stack/runtime@0.7.8
    - @party-stack/sql-ontology-storage@0.4.3

## 0.28.1

### Patch Changes

- 973aee5: Require Effect 4.1.
- Updated dependencies [973aee5]
- Updated dependencies [dcb0f82]
    - @party-stack/connect@0.4.11
    - @party-stack/node-runtime@0.4.13
    - @party-stack/ontology-backend@0.10.1
    - @party-stack/ontology-replica@0.9.2
    - @party-stack/ontology-server@0.16.2
    - @party-stack/ontology-spec@0.8.1
    - @party-stack/ontology-storage@0.5.2
    - @party-stack/runtime@0.7.7
    - @party-stack/sql-ontology-storage@0.4.2

## 0.28.0

### Minor Changes

- c566a0f: A typed query without `select` returns whole objects, typed as its object type, at the root, nested, or with `first()`. Pins take such queries directly, so a download needs no empty `.select(() => ({}))`. `compileQuery(query, { entityMode: true })` compiles a document that names objects rather than returning values, as pins and policy grants are: an unselected query selects nothing, so a pin retains the whole object and a grant exposes only its key.

### Patch Changes

- Updated dependencies [74f7bc4]
- Updated dependencies [ff24734]
- Updated dependencies [c566a0f]
    - @party-stack/ontology-backend@0.10.0
    - @party-stack/ontology-storage@0.5.1
    - @party-stack/ontology-spec@0.8.0
    - @party-stack/connect@0.4.10
    - @party-stack/node-runtime@0.4.12
    - @party-stack/ontology-replica@0.9.1
    - @party-stack/ontology-server@0.16.1
    - @party-stack/runtime@0.7.6
    - @party-stack/sql-ontology-storage@0.4.1

## 0.27.0

### Minor Changes

- 404f0df: Grouped queries. A `Query` can group its rows by named keys (`groupBy`) and select aggregates: `count` (optionally distinct), `sum`, `avg`, `min`, `max` and `percentile`, each with its own `where` filter. `timeBucket` groups timestamps by fixed intervals or by calendar units in a time zone. Exact queries return plain rows; `accuracy: "approximate"` returns `{ rows, approximate, truncated }`.

    `LiveOntology.query(document, { inputs, signal })` runs a document once against the source without syncing rows. Backends can aggregate natively through the new optional `aggregateSubset`; provider backends that cannot fail a grouped query instead of reading every row. Foundry aggregates through its objects aggregate endpoint. The new `@party-stack/ontology-sql` compiles queries and aggregates to SQL, and `@party-stack/duckdb-ontology` is a read-only backend over DuckDB relations.

- ff7d0b8: Rename query functions to functions, so they no longer read as part of the query language.

    - The IR's `queryFunctionTypes` is now `functions`, and `QueryFunctionTypeDef` is `FunctionDef`. Regenerate generated ontology files.
    - `LiveOntology.queryFunctions` is now `LiveOntology.functions`.
    - The backend method `queryFunction` is now `executeFunction`, and the `QueryFunction` RPC is `ExecuteFunction`.
    - Policy rules for functions are `policy.functions`, and each names its function as `function` (was `queryFunctionType`). Encrypted-value targets name it the same way.
    - Generated ontology types list functions under `functions`, and helpers follow (`FunctionName`, `FunctionByName`).
    - The meta ontology's `QueryFunctionType` object type is now `Function` (`meta.objects.Function`). Its generated type is `Function`, exported from `@party-stack/ontology` as `MetaFunction`.

    Replicas keep their cached rows: the definition contract changes once, and the reset plan clears no object type. A meta replica refetches function definitions.

- db0983d: Typed queries. Codegen emits `generated/query.ts` with `query = queryBuilder<Ontology>()`, and `query.from({ task: "Task" })` builds Query IR from the ontology's generated types, with expressions and aggregates (`eq`, `count`, `related`, `map`, …) as plain functions. Aliases name the IR's bindings; `query({ inputs: {...} })` declares inputs, which callbacks read as `$inputs` next to the rows and every query from it requires; callbacks read the session's context, typed, as `$context`; plain strings, numbers, booleans, `null`, timestamps and dates in a selection are literals; rows are proxies, so struct fields read as `project.site.city`; links are followed by name with `related(row, "link")`; grouped queries read keys by name (`.groupBy(({ task }) => ({ status: task.status })).select(({ status }) => …)`); `caseWhen({ when, then }, …, { else })` picks a value by condition and `selectCase` includes fields by condition, typed as a union of arms, and several spreads combine; `timeBucket`'s time zone and origin take expressions. Result types are inferred (`QueryResult<typeof query>`), as are the inputs a query requires (`QueryInputs<typeof query>`), and reads outside their scope fail to compile. `definePin` takes a typed query, or a record of them, and infers the pin's inputs. `LiveOntology.query` takes a typed query, or a record of them, requires the inputs it reads, and resolves to its result type.

    Generated ontology types now include each object type's `links`, with their target type and cardinality.

    Breaking: the low-level IR builders and query helpers moved from `@party-stack/ontology-spec/query` and `@party-stack/ontology/query` to `…/query/ir`. Update imports of `field`, `sub`, `selectField`, `ObjectSubset`, `validateQueryDocument` and the other helpers to the new path.

### Patch Changes

- Updated dependencies [404f0df]
- Updated dependencies [ff7d0b8]
- Updated dependencies [db0983d]
    - @party-stack/ontology-spec@0.7.0
    - @party-stack/ontology-storage@0.5.0
    - @party-stack/ontology-backend@0.9.0
    - @party-stack/ontology-replica@0.9.0
    - @party-stack/ontology-server@0.16.0
    - @party-stack/sql-ontology-storage@0.4.0
    - @party-stack/connect@0.4.9
    - @party-stack/node-runtime@0.4.11
    - @party-stack/runtime@0.7.5

## 0.26.5

### Patch Changes

- Updated dependencies [50f272b]
    - @party-stack/ontology-spec@0.6.0
    - @party-stack/ontology-storage@0.4.5
    - @party-stack/ontology-backend@0.8.4
    - @party-stack/ontology-server@0.15.4
    - @party-stack/connect@0.4.8
    - @party-stack/ontology-replica@0.8.4
    - @party-stack/sql-ontology-storage@0.3.7
    - @party-stack/node-runtime@0.4.10
    - @party-stack/runtime@0.7.4

## 0.26.4

### Patch Changes

- f72f140: Open existing Expo replicas using the Effect React Native SQLite adapter and OP-SQLite. Add a scoped Hermes worker with headless Expo module registration and Metro support for embedded bundles and Expo Updates.

    Start a dedicated worker with `new ExpoWorker(new URL("./issues.worker.ts", import.meta.url))`. Import `workerClient` and `serveOntologyWorker` from `@party-stack/expo-runtime/worker`.

    Serve ontology RPCs from a dedicated Expo replica worker and connect memory views through a scoped worker client. The integration acquires the durable owner before opening the server.

    Generalize the TanStack patch CLI as `@party-stack/dependency-patches`. The default group configures TanStack DB. The `op-sqlite` group configures runtime-scoped SQLite bindings. The Expo worker package provides its own iOS and Android hosts and Metro integration.

    Make the ontology collection persistence callback compatible with Expo SDK 57’s default Hermes Babel transform.

## 0.26.3

### Patch Changes

- Updated dependencies [23654df]
- Updated dependencies [87b9e57]
    - @party-stack/ontology-backend@0.8.3
    - @party-stack/ontology-replica@0.8.3
    - @party-stack/ontology-storage@0.4.4
    - @party-stack/ontology-spec@0.5.3
    - @party-stack/connect@0.4.7
    - @party-stack/ontology-server@0.15.3
    - @party-stack/sql-ontology-storage@0.3.6
    - @party-stack/node-runtime@0.4.9
    - @party-stack/runtime@0.7.3

## 0.26.2

### Patch Changes

- 96eccdb: A collection no longer encodes every row it receives to detect changes.

    To skip rewriting unchanged rows, the TanStack collection layer encoded each incoming row to a string twice (once to compare, once to remember) and kept the string. A first load has nothing to compare with, yet it encoded every row and held a second, encoded copy of the whole collection. A row is now fingerprinted only when a different object arrives for a key the collection already holds, and a row offered again as the same object is not read at all.

    The replica also stops copying each incoming row of an object type that has no encrypted property.

- a497446: A limited list no longer has to end its order with the primary key to load only its window.
  TanStack DB already breaks ties by key in a query's results; the DB patch now does the same in
  an exact window's comparator, and the collection appends the primary key, ascending, to the
  order it sends the replica. In development, a limited list that still loads every matching row
  says why, once per object type and reason.
- a4219bc: A replica's status no longer measures what it stores. Usage is its own request.

    Every status computation measured the object cache by reading, decoding and re-encoding every cached row of every object type, and the status is recomputed on each change while something follows it: the system ontology's `Replica` row, a sync indicator, devtools. With ~3k cached objects of ~110 properties that was about a second of work per change on a phone, repeated all through a load.

    - **Breaking:** `ReplicaStatus` no longer has `cache` or `capacity`. They are a `ReplicaUsage` (cache bytes by object type, the attachment cache, budgets and platform capacity), measured when asked for: `replica.usage` on a replica, and for the replica a view syncs through, a `replicaUsage()` query function on the system ontology (`ontology.system.queryFunctions.replicaUsage()`), served through the same resource as the `Replica` row. The devtools Storage tab measures when it opens a source and on Refresh.
    - Sizes are measured where the rows are stored, without reading or decoding them: `Tables` gains `storedBytes(tables)` (drivers may implement `dataBytes`; SQLite and PostgreSQL sum in the database), and `tableUsage` uses it unless given a custom `size`. Cache budgets (`cache.objects.maxBytes`) measure the same way.
    - The `Replica` status row is written from one status computation per change, and skips storage when the row is unchanged.

- 146a569: The storage value codec reads and writes timestamps without Temporal's parser and formatter where it can prove the same result, and the path from a replica to a collection has spans where it had none.

    - A stored row is decoded and encoded many times on its way through a replica, and a wide row holds dozens of timestamps. An instant written at second or exact millisecond precision is now parsed with the engine's own date code, checked against the exact text; an ISO calendar date is built from its digits; an instant in years 0000 to 9999 is formatted from its epoch value. Any other text, and every invalid one, still goes to Temporal. The stored format is unchanged, byte for byte.
    - New spans: `Replica.observe.read` (a full read of an observed subset: the first batch, or a repair after a missed commit or a change under a window), and `Ontology.collection.compare` and `Ontology.collection.commit` under `Ontology.collection.publish` (choosing what changed, and the collection's own commit with its indexes and live queries).

- Updated dependencies [e39bc5b]
- Updated dependencies [96eccdb]
- Updated dependencies [d3ac301]
- Updated dependencies [70a53a9]
- Updated dependencies [d08dd62]
- Updated dependencies [cfbdd2f]
- Updated dependencies [5e0ee96]
- Updated dependencies [076e9b5]
- Updated dependencies [a4219bc]
- Updated dependencies [b18e5a6]
- Updated dependencies [96eccdb]
- Updated dependencies [e307a51]
- Updated dependencies [5e0ee96]
- Updated dependencies [146a569]
- Updated dependencies [f1ca245]
    - @party-stack/ontology-backend@0.8.2
    - @party-stack/ontology-replica@0.8.2
    - @party-stack/ontology-storage@0.4.3
    - @party-stack/sql-ontology-storage@0.3.5
    - @party-stack/ontology-server@0.15.2
    - @party-stack/node-runtime@0.4.8
    - @party-stack/connect@0.4.6
    - @party-stack/runtime@0.7.2

## 0.26.1

### Patch Changes

- Updated dependencies [b1b788a]
- Updated dependencies [b2c7d07]
- Updated dependencies [6bf1653]
- Updated dependencies [3f602c2]
    - @party-stack/ontology-replica@0.8.1
    - @party-stack/sql-ontology-storage@0.3.4
    - @party-stack/ontology-storage@0.4.2
    - @party-stack/ontology-spec@0.5.2
    - @party-stack/ontology-server@0.15.1
    - @party-stack/node-runtime@0.4.7
    - @party-stack/connect@0.4.5
    - @party-stack/ontology-backend@0.8.1
    - @party-stack/runtime@0.7.1

## 0.26.0

### Minor Changes

- a487c50: An action can set its own timeout with `timeoutMs`, overriding the outbox's `outbox.timeoutMs`, for actions known to take long. Pass it in `outbox.enqueue` requests or as an action option. It is saved with the action, so it survives restarts and travels to the parent replica that sends it. Without one, the default grows by about 10 seconds per megabyte of attachment bytes the action still has to upload.

    `outbox.remove` and `outbox.retry` no longer take `allowUnknownOutcome`. An action whose last send may have committed can now be retried or removed directly; only an action being sent or awaiting confirmation is refused. Removing one rereads what it could have changed. An app can tell the case from `lastError.actionOutcome === "unknown"` and confirm with the user first. `OntologyOutboxEntry.retryRequiresAcknowledgement` is removed.

    A child replica now sends newly staged attachment bytes to its parent before its first submit, instead of submitting, being turned away for missing bytes, and sending them then. Bytes already handed over are not resent on forwarding retries. If the parent no longer has them, the child still sends them again.

### Patch Changes

- Updated dependencies [42fe34d]
- Updated dependencies [a487c50]
    - @party-stack/ontology-replica@0.8.0
    - @party-stack/ontology-backend@0.8.0
    - @party-stack/ontology-server@0.15.0
    - @party-stack/connect@0.4.4
    - @party-stack/sql-ontology-storage@0.3.3

## 0.25.0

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
    - @party-stack/ontology-spec@0.5.1
    - @party-stack/ontology-storage@0.4.1
    - @party-stack/ontology-backend@0.7.0
    - @party-stack/ontology-replica@0.7.0
    - @party-stack/ontology-server@0.14.0
    - @party-stack/runtime@0.7.0
    - @party-stack/connect@0.4.3
    - @party-stack/sql-ontology-storage@0.3.3
    - @party-stack/node-runtime@0.4.6

## 0.24.0

### Minor Changes

- babd85a: Update and delete action logic can target a list of object references and applies the step to each referenced object, as Foundry's modify and delete rules do with object-list parameters.

    `validate` now checks the type of every value action logic writes to a property (issue code `IncompatibleAssignment`), using the same compatibility rule as parameter defaults. An object reference and its object type's primary-key type are interchangeable in both directions.

    New `omitInvalid(ontology)` in `@party-stack/ontology-spec` drops whatever `validate` rejects and returns `{ ontology, omitted, issues }`. A default whose type doesn't fit its parameter loses only the default; any other issue drops the definition it sits under, and validation reruns so definitions depending on a dropped one go too. `issues` lists what omission cannot fix (for example an invalid policy).

    `pull` from `@party-stack/ontology-backend/meta` (and the `@party-stack/ontology` Promise facade) runs `transform`, then `omitInvalid`, and fails only when issues remain. It still resolves to the IR and logs what it omitted; pass `includeOmitted: true` to resolve to `{ ontology, omitted }` instead. The `ontology pull` CLI prints a warning for each omitted definition.

    **Breaking:** a route that acquires its backend is now declared as `{ authenticate?, dangerouslyAllowInternalAccess?, open }` instead of a bare function or Effect. `open` returns the backend and binding, and can no longer return `authenticate` or `dangerouslyAllowInternalAccess` (a type error). Static bindings are unchanged. Each request is authenticated before the route opens, so unauthenticated requests no longer open routes. When opening fails (for example a definition load failure), a caller allowed internal access (`true`, or a predicate over the context from `authenticate`) gets the original error; others get the generic message. Replica routes require `true`.

    Replicas take `onDefinitionChange: "reset" | "error"` (default `"error"`). With `"reset"`, a replica opened with a definition whose contract differs from its stored cache clears cached data instead of failing with `SchemaMismatch`, inside its startup transaction so a failed open rolls back. It clears only object types whose own contract changed or that were removed; other types keep their rows and coverage, and action, link or query-function changes clear nothing. Changes to named value types, context or policy, or an unreadable stored definition, clear everything. The outbox, receipts and every download's desired query are kept; downloads that lost rows reinstall. Queued actions stay queued: their predictions are replayed against the new definition, one that no longer applies is dropped (the action is still sent), and send failures follow the outbox's `failureStrategy`. A cleared type's indexes are dropped and ensured again, so a changed primary key also opens. A reset now also clears each named download's membership and bytes, not only the default one's.

    **Breaking:** managed replica routes drop `definition: { ir?, onIncompatible? }`. Use the replica's `onDefinitionChange: "reset"` in place of `onIncompatible: "rebuild"`, and, on an upstream route, a top-level `ir` for the application contract. `ReplicaDefinitionOptions` is no longer exported. Managed replica routes no longer accept `source` or `bootstrap`; the server fills those in.

    **Breaking:** the single-pin API is removed; downloads are named pins only (`ontology.pins(definePin(name, { query, attachments })).set(inputs)`, status in its `.collection`). Removed: the `ReadPin`, `WatchPin`, `SetPin` and `ClearPin` RPCs; the replica's `demand.setPin`, `clearPin`, `pinStatus` and `pinStatusChanges` and the `pin` field of replica status; `ReplicaPinControls`, `PinStatus`, `PinGraph`, `PinOptions` and their schemas; `LiveOntology.pins.get`, `set`, `clear()` and `subscribe`; the `pins` option and client field; and React's `useOfflinePin`. The `pins` resource is now authorized as the `Pins` operation. `OntologyServer.syncOnce` resolves to `{ pins }`, every named download with its readiness and error. A replica releases a download left by the old API once when it opens.

    **Breaking:** `makeReplica`, `Replica.layer`, registrations and managed replica routes take `definition` in place of `ir`: `{ kind: "static", ir }` for a fixed definition, or `{ kind: "dynamic", meta, select? }` for one read from a metadata backend. Replace `ir` with `definition: { kind: "static", ir }`. A dynamic replica keeps a replica of the metadata it reads, in the same storage, demanding exactly the rows the definition was built from, so it opens offline under the definition it last read and follows changes as that metadata syncs; after a change it reads the definition again once every row it was read from is current. `select` takes `pull`'s `objectTypeNames`, `actionTypeNames`, `queryFunctionTypeNames` and `transform`. `backend` may be a function of the definition, returning a backend or `{ backend, source }`. A followed replica reopens behind the same handle under each definition that differs: writes in progress finish first, reads and waits run again on the new engine, live queries switch to it, and held demand is acquired again. `replica.definition` exposes `current` and `changes`. If a new definition cannot open, the replica keeps serving the previous one until the source supplies one that opens. `ReplicaStatus` has `definition: { hash, error? }`: the contract hash of the definition the replica is open under, and an error when a newer definition could not be read or opened. Before an engine closes for a reopen it is retired: calls and delivery, demand and change streams still on it fail with a retryable `Unavailable`, so children resume against the new engine (they previously got `InvalidRequest` and stopped replicating). A managed replica reopens its account's partition without reading its definition, so it opens offline. Children that resume their delivery stream after a reopen receive only the changed types again. Requests from a protocol client carry the contract hash of the definition it accepted, and a server now serving another definition rejects them with `SchemaMismatch`.

    `LiveOntology` has `definition` (`get()` and `subscribe(listener)`), which reports `"stale"` once a view fed by a client sees the server's definition change. `OntologyProvider` closes an owned view and opens it again under the new definition; borrowed views are left to their owner. A view fed by a client now opens its local replica with `onDefinitionChange: "reset"` (configurable through the new `onDefinitionChange` view option), so a reopened view clears only the changed types. Servers serve the definition a replica is open under, for managed routes and for a replica passed in directly.

    A dynamic replica whose backend fails with `SchemaMismatch` revalidates its metadata. Every route with a definition serves it as meta ontology rows on its `meta` resource (Describe reports `meta: true`), with the same access as `Describe`, and protocol clients expose it as `client.metaBackend`; metadata requests are fenced to the client's accepted definition. While something follows `client.definition.changes`, the client watches that resource and checks the description again when it changes (after a random delay of up to two seconds), so an idle `LiveOntology` view, and an `upstream` route, learn of a new definition without a failed request. `makeMetadataBackend(ir, { replaced })` reports `replaced` to watches. Without realtime there is no watch, and the next request after a change reports it.

    **Breaking:** `Describe` no longer carries the definition, and reports protocol version 2; clients require version 2 from a fresh description (a retained version 1 description still opens with its definition). It returns the binding and capabilities with `definitionHash` and a new `contractHash`; clients read the definition from the `meta` resource in one request and check it against `definitionHash`. A local client uses its server's definition object while it is the one described. A retained client takes `{ description, ir }`: `OntologyClientOptions.ir` is the definition the description was accepted with. `OntologyClientOptions.resource` opens the `pins` or `meta` resource directly. The partition catalog stores each partition's context (and an `upstream` route's description) instead of its definition; records from older versions are read and rewritten. `route.definition` (`OntologyRouteContext`) is removed. An `upstream` route without an application contract has a dynamic definition read from the parent's `meta` resource, so it opens offline, and follows it through the parent's metadata watch or a `SchemaMismatch` on its next request. On a dynamic replica, an action the source rejects with `SchemaMismatch` before committing it stays queued (a retryable `Unavailable`) and is sent again after the reopen. A dynamic replica's metadata replica uses the replica's `live` setting and demand policy, so the definition follows the same freshness rules as the data. **Breaking:** the registration's `beforeOpen` hook is removed; use `onDefinitionChange: "reset"`.

    `OntologyIR` value, object, action and query function types and properties take an optional provider `id`, and a link type's `id` is now optional (**Breaking** for code that read it: use `linkTypeId`). An id defaults to the name, or for a link type to its source object type and `target.name` (`objectTypeId`, `linkTypeId` and so on; `withDefinitionIds` and `withoutDefaultIds` fill in or drop defaults). Meta ontology rows always carry ids, and `makeMetadataBackend` serves a definition with its defaults filled in. Ids are not part of the contract, so a generated definition (generated files leave ids out) is compatible with the provider's; a replica still clears an object type whose id, or whose property's id, changed when both definitions set it. The Foundry adapter sets ids from RIDs, now also for value and query function types. `pull` reads every value type in the same request as the rest and keeps the ones the selection uses, so it makes one request. Definition signatures and hashes no longer depend on the order of a definition's named collections or on optional definition fields set to `undefined`.

    **Breaking:** `PullOptions.transformPulledOntology` (and the `ontology pull` config and Salesforce pull config option of the same name) is renamed `transform`.

    A child replica's reconnect wait is jittered between half and all of `retryIntervalMs`, so children that lose their streams together spread their reconnects. The Foundry adapter now reports unknown properties, object, link and action types, parameters, and properties no longer searchable or sortable as `SchemaMismatch`, and `OntologySyncing` as a retryable `Unavailable`.

    **Breaking:** an `upstream` route is a followed replica. With `onDefinitionChange: "reset"`, a new parent definition reopens the replica in place; the route is no longer dropped and reopened. The catalog's `rebuild` is removed, along with its pending-rebuild marker (a marker left by an older version is read as the retained description). `route.definition` is removed in favour of a dynamic definition with a per-definition `backend`.

    Storage can remove indexes. `Transaction.dropIndex(table, name)` (and `TablesService.dropIndex`) removes an index's definition, its entries and any native index in the caller's transaction, so a later `ensureIndex` may reuse the name with a different definition; dropping a missing index does nothing, and the table's schema stamp cannot be dropped. `indexes(table)` lists a table's current index definitions in read and write transactions. **Breaking** for custom drivers: `DriverTransaction` now requires `deleteIndex(table, name)`, which the memory, IndexedDB, SQLite and PostgreSQL drivers implement, and the shared `runContract` exercises it.

### Patch Changes

- Updated dependencies [babd85a]
    - @party-stack/ontology-spec@0.5.0
    - @party-stack/ontology-backend@0.6.0
    - @party-stack/ontology-server@0.13.0
    - @party-stack/ontology-replica@0.6.0
    - @party-stack/ontology-storage@0.4.0
    - @party-stack/sql-ontology-storage@0.3.2
    - @party-stack/connect@0.4.2
    - @party-stack/node-runtime@0.4.5
    - @party-stack/runtime@0.6.3

## 0.23.7

### Patch Changes

- Updated dependencies [e8d6e91]
    - @party-stack/ontology-replica@0.5.1
    - @party-stack/ontology-server@0.12.1

## 0.23.6

### Patch Changes

- Updated dependencies [0f3d26a]
- Updated dependencies [677b13b]
    - @party-stack/ontology-replica@0.5.0
    - @party-stack/ontology-backend@0.5.0
    - @party-stack/ontology-server@0.12.0
    - @party-stack/connect@0.4.1
    - @party-stack/sql-ontology-storage@0.3.1

## 0.23.5

### Patch Changes

- eabf393: Keep answering reads while large collections load or refresh, and add stale-while-revalidate.

    - A read whose demand existing coverage already proves (for example a filtered query inside a pinned whole collection) resolves from one read transaction instead of queueing behind running loads.
    - For backends without a change journal, subset fetches now run outside the replica's sync gate. A cold read is no longer blocked by a slow refresh of another subset, and actions dispatch and confirm while a refresh is fetching. Only the short install transactions take the gate. Each fetch is numbered when it starts, and an install skips rows a later-started fetch or watch change already wrote, so overlapping loads can finish in any order. An install that would land while an action is sending, or committed but unconfirmed, is dropped and reloaded after confirmation, so a prediction is never shown twice. A load whose demand is invalidated mid-fetch still installs its rows, without proving coverage, and fetches again, at most twice, so a refresh slower than the poll interval always lands. The new `demand.maxConcurrentLoads` (default 6, matching browsers' HTTP/1.1 per-host connection limit) caps fetches in flight.
    - The new `demand.refresh.maxStaleAgeMs` serves coverage that is no longer fresh, but younger than the bound, right away. Its `coverageProof` reports `stale: true` and `confirmedAt` while a background refresh replaces it. Under this option, poll ticks and `revalidate()` mark coverage due instead of invalidating it, so a refresh that takes longer than the poll interval still installs. Coverage past the bound, invalidated coverage, and demands with a terminal load failure are never served stale. It defaults to ten times `maxCoverageAgeMs` (10 minutes with the default 60 s) for replicas that sync in the background, and to 0 for one-shot (`live: false`) replicas, which would never refresh what they serve. **Behavior change:** reads of expired coverage now return cached data at once instead of waiting for the reload. Set `maxStaleAgeMs: 0` to keep the old behavior, for example for authorization data.
    - Under continuous edits, loads still install: the outbox takes the sync gate one action at a time and lets waiting installs go between actions, instead of holding it for its whole queue. Previously a steady stream of edits blocked every load.
    - Reads take priority over background refreshes: loads no reader waits for leave one fetch slot free.
    - Under `maxStaleAgeMs`, a demand's poll tick marks only its own coverage due, so a type with many demands is refreshed once per interval rather than once per demand.
    - Journal-backed, delivery and protocol-source replicas keep their existing gated scheduling.
    - Remove the unused `touchedTypes` field from pending actions. History recovery, its only reader, already requests every demanded subset. Entries from older peers that still carry the field decode normally.
    - Coverage ages survive a device clock corrected backwards: a clock reading more than a second earlier than the newest time the replica has seen invalidates every age-based confirmation from before, instead of letting old data look fresh for the size of the correction.
    - An explicit pass now reports a load that failed before the pass waited for it; previously a fast failure could leave `syncOnce` reporting success.
    - A backend request that throws (a defect rather than a `BackendError`) now fails with `Internal` under every scheduling: fetches, action dispatch (recorded as an unknown outcome, so it is never retried blindly), change pulls, queries and validation. Previously detached loads resolved their readers as if they had succeeded, gated reads died, and a crashed dispatch could stop the outbox worker. Subscriptions already handled this.
    - An action retried after an attempt that may have committed (a deduplicating backend retries it rather than blocking) now holds back snapshots and watch changes until its retry settles, as an action in flight does. Previously a load in between could show the action twice: its commit in the confirmed row, plus its prediction on top. This affected both schedulings.
    - When an attempt may have committed and will not be retried, the replica revalidates every age-based confirmation, as it does for a receipt whose affected list is incomplete, so the commit shows without waiting for coverage to expire.
    - An action that is not replayed because the queue is stopped at a blocked action (it or an earlier one) is now labelled `prediction: "dropped"` instead of keeping its last label.

- Updated dependencies [94fe53b]
- Updated dependencies [ae2426b]
- Updated dependencies [eabf393]
    - @party-stack/connect@0.4.0
    - @party-stack/ontology-server@0.11.8
    - @party-stack/ontology-replica@0.4.0
    - @party-stack/ontology-backend@0.4.0
    - @party-stack/sql-ontology-storage@0.3.1

## 0.23.4

### Patch Changes

- Updated dependencies [d83db65]
    - @party-stack/ontology-spec@0.4.0
    - @party-stack/connect@0.3.3
    - @party-stack/ontology-backend@0.3.2
    - @party-stack/ontology-replica@0.3.3
    - @party-stack/ontology-server@0.11.7
    - @party-stack/ontology-storage@0.3.1
    - @party-stack/sql-ontology-storage@0.3.1
    - @party-stack/node-runtime@0.4.4
    - @party-stack/runtime@0.6.2

## 0.23.3

### Patch Changes

- 22939ac: `ontology pull` now writes `import { defineOntology, o } from "@party-stack/ontology"` into `src/ontology/ontology.ts` instead of importing from `@party-stack/ontology-spec`. Packages that depend only on `@party-stack/ontology` could not resolve the old import, so the pulled ontology silently typed as `any`. `writePulledOntology` now defaults its import path to `@party-stack/ontology` as well.

## 0.23.2

### Patch Changes

- Updated dependencies [7f13a4d]
    - @party-stack/ontology-backend@0.3.1
    - @party-stack/connect@0.3.2
    - @party-stack/ontology-replica@0.3.2
    - @party-stack/ontology-server@0.11.6
    - @party-stack/sql-ontology-storage@0.3.0

## 0.23.1

### Patch Changes

- Updated dependencies [6038606]
    - @party-stack/ontology-replica@0.3.1
    - @party-stack/ontology-server@0.11.5

## 0.23.0

### Minor Changes

- 400f04c: **Breaking:** storage filters are now ontology-spec expressions. `Query.where` is a spec `Expression` from a validated subset over the `row` binding (`rowBinding`): row fields (`getAt` paths), literals, `length` of a field, eq/ne/lt/lte/gt/gte, `in` with a literal list, `contains`, `like`/`ilike`, and/or/not. The separate `Predicate` AST (`{ op, left, right }`) and its `Operand` type are removed; use the `Filter` type. The `eq`, `inArray`, `and`, … helpers keep their signatures and now build spec expressions, and `filterOperand`, `filterField`, `inValues`, `rebindFilter` and `mapFilterFields` read or rewrite them. `isEmpty` is removed: use `eq(length(field("tags")), 0)`, which also matches a missing list.

    Spec `length` now lowers to storage `length` for any comparison and bound, on list and string fields, instead of only as an emptiness test rewritten to `isEmpty`. A list with a size index answers every `length` comparison from that index in memory, IndexedDB and SQL storage. Without one, SQL storage compiles an emptiness test (`= 0`, `> 0`, …) from the list's multi-entry projection with `json_array_length`, and memory and IndexedDB storage evaluate `length` on rows; string lengths are always evaluated on rows. Foundry sends `length(array) == 0` (and `< 1`, `<= 0`) as `isNull`, and `> 0` (`>= 1`) as its negation, both exact.

    `compileObjectSubset` now validates and normalizes a subset's filter into the storage subset instead of translating it, and `objectSubset` and policy planning embed storage filters back into spec subsets by renaming the binding. Replicas drop persisted coverage and action-retention records whose filters predate this format when they open.

### Patch Changes

- Updated dependencies [bba940a]
- Updated dependencies [400f04c]
    - @party-stack/ontology-storage@0.3.0
    - @party-stack/sql-ontology-storage@0.3.0
    - @party-stack/ontology-backend@0.3.0
    - @party-stack/ontology-replica@0.3.0
    - @party-stack/connect@0.3.1
    - @party-stack/node-runtime@0.4.3
    - @party-stack/ontology-server@0.11.4
    - @party-stack/runtime@0.6.1

## 0.22.2

### Patch Changes

- b9eb3bd: Missing-value and empty-list checks push down exactly instead of forcing query-result demand. `isUndefined`/`isNull` work on every field type, including lists and structs. The query language gains a `length` expression (lists and strings; a missing value has length 0, as in TanStack DB), and TanStack's `length(list)` passes through to it. Storage accepts `length` only as an emptiness test (`length(list)` compared with 0 or 1), which it lowers to "missing or empty" with a new `isEmpty` predicate; other uses still need query-result demand.

    Foundry filters were checked against the search API and corrected: `like`/`ilike` no longer sends term searches that dropped rows for substrings inside words, or leading wildcards that failed with a server error; a pattern that starts with a word is sent as a token-prefix wildcard. Ranges, `ne` and negations of exact filters are now sent exactly, and on arrays `isNull` answers "missing or empty".

- 40a3627: Outbox entries report whether their prediction is reflected locally. `prediction` is
  `"applied"`, `"dropped"` (the last replay failed; `predictionError` says why, and the
  action is still pending and sent) or `"none"` (confirmed visibility, or predicted by a
  parent). Servers project the prediction error like other action errors.
- Updated dependencies [40a3627]
- Updated dependencies [b9eb3bd]
- Updated dependencies [403708c]
- Updated dependencies [dfefbac]
- Updated dependencies [40a3627]
- Updated dependencies [40a3627]
- Updated dependencies [40a3627]
- Updated dependencies [40a3627]
- Updated dependencies [2f8567b]
- Updated dependencies [d5ca58e]
- Updated dependencies [03f4516]
- Updated dependencies [cc43c56]
- Updated dependencies [40a3627]
- Updated dependencies [40a3627]
    - @party-stack/connect@0.3.0
    - @party-stack/ontology-replica@0.2.3
    - @party-stack/ontology-spec@0.3.1
    - @party-stack/ontology-storage@0.2.2
    - @party-stack/ontology-server@0.11.3
    - @party-stack/ontology-backend@0.2.2
    - @party-stack/sql-ontology-storage@0.2.2
    - @party-stack/runtime@0.6.0
    - @party-stack/node-runtime@0.4.2

## 0.22.1

### Patch Changes

- Updated dependencies [e971546]
    - @party-stack/ontology-replica@0.2.2
    - @party-stack/ontology-server@0.11.2

## 0.22.0

### Minor Changes

- 501b4a5: Rename the expression helper from `row(name)` to `local(name)`, matching the
  underlying `localReference` expression. The helper can reference any locally
  bound value, including query rows and scalar map items.

    Update related query sources to `related(local("project"), "issues")`.
    `related` still accepts an expression; query sources currently require an ancestor
    local binding. The generated IR is unchanged, including persisted pin definitions.

### Patch Changes

- Updated dependencies [501b4a5]
    - @party-stack/ontology-spec@0.3.0
    - @party-stack/connect@0.2.1
    - @party-stack/ontology-backend@0.2.1
    - @party-stack/ontology-replica@0.2.1
    - @party-stack/ontology-server@0.11.1
    - @party-stack/ontology-storage@0.2.1
    - @party-stack/sql-ontology-storage@0.2.1
    - @party-stack/node-runtime@0.4.1
    - @party-stack/runtime@0.5.1

## 0.21.0

### Minor Changes

- ca220d2: Replace the SQLite ontology attachment coordinator with shared transactional blob
  storage and a common owned backend composition. Remove the sqlite-ontology package.
  Rename durable-object-ontology to durable-object-ontology-storage and consolidate
  its R2 implementation on Alchemy's client, with separate storage bridges and an
  Alchemy constructor/resource example. Verify interrupted write/reader recovery with
  real local Durable Object resets.

    Stream attachment helper transfers over Effect RPC with scoped upload ownership,
    bounded acknowledged chunks, size/sequence validation and cancellation. Support
    source-only backend attachment/query helpers without constructing LiveOntology.
    Keep Effect test aliases from redirecting Vitest worker entry points.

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

- 92480df: Extract the complete ontology specification, pure helpers, JSON codecs, and code
  generation into ontology-spec, while preserving existing ontology public imports.
  Keep live collections, installations, metadata pulling, and backend integration
  in ontology. Support standalone model generation without live factories and
  retain the explicit self-hosted IR bootstrap.

    Add opt-in Effect v4 model/schema generation using the same ontology definitions.
    Generated codecs bridge portable models and Effect Result values, with Temporal
    ISO codecs and no Effect runtime dependency in ordinary spec imports.

    Compile the same Effect codec registries directly from runtime ontology IR,
    without generated source or evaluation, for dynamically installed definitions.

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

- 05420e3: Rename the linkHop expression and its helpers to related. Validate both to-one
  object results and to-many object lists, preserving target object types through
  map bindings and nested traversal. Correct reverse-name inference for self-links.
  Keep action execution limited to to-one relationships with an explicit unsupported
  error for to-many execution.
- 99f5c47: Consolidate native blob metadata in ontology-storage and remove the separate blobs
  package and unused TanStack metadata collection. Maintain schema-derived attachment
  references with object and replica transactions, distinguish identity retention
  from byte pins, and collect unreferenced staged uploads/metadata after a configurable
  orphan grace. Add scoped file-backed reads and atomic receipt binding with durable
  recovery when local mapping conflicts.

### Patch Changes

- Updated dependencies [ca220d2]
- Updated dependencies [92480df]
- Updated dependencies [92480df]
- Updated dependencies [9298a20]
- Updated dependencies [05420e3]
- Updated dependencies [92480df]
- Updated dependencies [99f5c47]
    - @party-stack/sql-ontology-storage@0.2.0
    - @party-stack/ontology-server@0.11.0
    - @party-stack/ontology-backend@0.2.0
    - @party-stack/ontology-storage@0.2.0
    - @party-stack/runtime@0.5.0
    - @party-stack/ontology-replica@0.2.0
    - @party-stack/connect@0.2.0
    - @party-stack/node-runtime@0.4.0
    - @party-stack/ontology-spec@0.2.0

## 0.20.0

### Minor Changes

- 4823958: Align Expo runtime dependencies on SDK 57 and provide a required Expo Blob/File polyfill. Hash Expo storage names, and verify idempotent cleanup closes SQLite before deletion.

    Expose optional awaitable collection refresh utilities and implement full Foundry snapshot refresh, preserving subscriptions and propagating failures. Use fresh committed snapshots for operation acknowledgement when edit history is unavailable.

    Upgrade TanStack DB and integrations to their latest releases and adapt persistence adapters and coordination to explicit storage targets.

### Patch Changes

- Updated dependencies [4823958]
    - @party-stack/blobs@0.6.2
    - @party-stack/connections@0.3.2
    - @party-stack/node-runtime@0.3.2
    - @party-stack/runtime@0.4.2

## 0.19.1

### Patch Changes

- bf65731: Migrate workspace builds and checks to Vite+ and TypeScript 7, with shared library and TanStack Start configuration packages. Preserve unbundled ESM library outputs and declarations, enable React Compiler for Start apps, and update React Table to v9.

    Clean up lint findings across packages, fix HTTP header normalization, enable automatic indexing for local collections, and migrate Devtools live queries to the current TanStack DB API. Ontology generation no longer depends on Prettier; generated files retain their existing header and can be formatted by the consuming project.

    Update the Vite React plugins and their React Compiler integration, and test React libraries and example apps against React 19.3.

- Updated dependencies [bf65731]
    - @party-stack/blobs@0.6.1
    - @party-stack/connections@0.3.1
    - @party-stack/coordination@0.3.1
    - @party-stack/errors@0.2.1
    - @party-stack/icons@0.2.1
    - @party-stack/node-runtime@0.3.1
    - @party-stack/runtime@0.4.1

## 0.19.0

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
    - @party-stack/blobs@0.6.0
    - @party-stack/connections@0.3.0
    - @party-stack/coordination@0.3.0
    - @party-stack/node-runtime@0.3.0
    - @party-stack/runtime@0.4.0

## 0.18.0

### Minor Changes

- 43dd60e: Add provider-neutral icon descriptors, canonical provider mappings and renderers, and ontology icon metadata conversion for Foundry and Salesforce.

### Patch Changes

- Updated dependencies [43dd60e]
    - @party-stack/icons@0.2.0

## 0.17.0

### Minor Changes

- 0e5e6d3: add non-live backend adapter mode for request-scoped ontology operations

## 0.16.8

### Patch Changes

- d1a1805: Upgrade the TanStack DB ecosystem, including DB 0.9.2, React DB 0.4.1, query DB collection 1.2.15, and SQLite persistence 0.2.23. Foundry and remote subset loads now propagate cancellation without sharing abortable transports.
- Updated dependencies [d1a1805]
    - @party-stack/blobs@0.5.7
    - @party-stack/connections@0.2.7
    - @party-stack/node-runtime@0.2.7
    - @party-stack/runtime@0.3.7

## 0.16.7

### Patch Changes

- c545376: Allow live ontology attachment creation to use an existing opaque ID and use it to stage remote multipart uploads while preserving file metadata and canonical attachment ID mappings.

## 0.16.6

### Patch Changes

- 316b641: Downgrade TanStack DB and its adapters to the versions used by the working Streamline development environment.
- Updated dependencies [316b641]
    - @party-stack/blobs@0.5.6
    - @party-stack/connections@0.2.6
    - @party-stack/node-runtime@0.2.6
    - @party-stack/runtime@0.3.6

## 0.16.5

### Patch Changes

- 6e2e337: downgrade db deps
- Updated dependencies [6e2e337]
    - @party-stack/node-runtime@0.2.5
    - @party-stack/connections@0.2.5
    - @party-stack/runtime@0.3.5
    - @party-stack/blobs@0.5.5

## 0.16.4

### Patch Changes

- cd0b360: improve salesforce integration, fix outbox settlement + handle missing pks
- Updated dependencies [cd0b360]
    - @party-stack/blobs@0.5.4
    - @party-stack/connections@0.2.4
    - @party-stack/node-runtime@0.2.4
    - @party-stack/runtime@0.3.4

## 0.16.3

### Patch Changes

- 81d897a: update db deps + start handling contains pushdown in foundry
- d2e1dbd: clarify attachment id contract + fix foundry impl
- Updated dependencies [81d897a]
    - @party-stack/node-runtime@0.2.3
    - @party-stack/connections@0.2.3
    - @party-stack/runtime@0.3.3
    - @party-stack/blobs@0.5.3

## 0.16.2

### Patch Changes

- 98faee7: fix authoritative action param resolution, foundry codec issues, and foundry sync resolution

## 0.16.1

### Patch Changes

- c366eb9: fix foundry user loading, null handling, and object-set-watcher crashes

## 0.16.0

### Minor Changes

- 2538365: Expose action parameter default resolution on live ontology actions.

## 0.15.0

### Minor Changes

- 81d84bb: Rename expression inputs to `inputReference`, promote UUID and current-time expressions to direct variants, convert Foundry list-of-struct action assignments with backend-neutral map and struct expressions, and safely apply structured property changes to sparse objects.

## 0.14.0

### Minor Changes

- 05ff1a7: add server-authoritative validation hooks

## 0.13.2

### Patch Changes

- 8791727: Add a portable authoritative SQLite ontology backend with injectable attachment
  bytes, plus a Durable Object wrapper that binds SQLite and R2 with shared
  better-sqlite3/workerd conformance coverage.

## 0.13.1

### Patch Changes

- 52d8adc: fix remote workflows
- Updated dependencies [52d8adc]
    - @party-stack/runtime@0.3.2
    - @party-stack/blobs@0.5.2
    - @party-stack/connections@0.2.2
    - @party-stack/node-runtime@0.2.2

## 0.13.0

### Minor Changes

- 07fbbce: Convert Foundry OMS parameter prefills into provider-neutral action defaults and preserve string constraints and suggestions.

## 0.12.1

### Patch Changes

- 45bcf88: upgrade tanstack db deps
- Updated dependencies [45bcf88]
    - @party-stack/node-runtime@0.2.1
    - @party-stack/connections@0.2.1
    - @party-stack/runtime@0.3.1
    - @party-stack/blobs@0.5.1

## 0.12.0

### Minor Changes

- b8fb08e: node runtime + add meta ontology to installations

### Patch Changes

- Updated dependencies [b8fb08e]
    - @party-stack/node-runtime@0.2.0

## 0.11.0

### Minor Changes

- 33f6858: auth + connections

### Patch Changes

- Updated dependencies [33f6858]
    - @party-stack/connections@0.2.0
    - @party-stack/runtime@0.3.0
    - @party-stack/errors@0.2.0
    - @party-stack/blobs@0.5.0

## 0.10.0

### Minor Changes

- 46268bc: Keep collection readiness helpers internal, scope action refresh metadata to remote ontology, and derive secured schema projection directly from policy configuration.

## 0.9.0

### Minor Changes

- 515f8dc: OSDK-free LiveOntology Gateway MVP: collection readiness and race-safe cleanup, non-blocking action refresh, structured remote errors, policy-aware describe projection, precise invalidation, attachments, and public Foundry action metadata. No generic link traversal, object-query helpers, or OMS/prefill metadata.

### Patch Changes

- Updated dependencies [515f8dc]
    - @party-stack/blobs@0.4.1

## 0.8.0

### Minor Changes

- a973080: add attachment constraints + metadata selection

### Patch Changes

- Updated dependencies [a973080]
    - @party-stack/blobs@0.4.0

## 0.7.0

### Minor Changes

- fe9443e: Add required action type identifiers to runtime metadata while keeping portable action definitions provider-neutral.

    Map Foundry action type RIDs into runtime metadata and support filtering the ActionType collection by ID.

## 0.6.0

### Minor Changes

- 1842e6c: Add required object and property identifiers plus title property metadata to runtime object metadata, while keeping portable ontology definitions provider-neutral.

    Map Foundry object and property RIDs into runtime metadata so downstream TanStack queries can filter the shared ontology metadata snapshot by ID.

## 0.5.0

### Minor Changes

- 5bdc4be: improve devtools

## 0.4.0

### Minor Changes

- 803610f: the big revamp

### Patch Changes

- Updated dependencies [803610f]
    - @party-stack/runtime@0.2.0
    - @party-stack/blobs@0.3.0

## 0.3.0

### Minor Changes

- 2ee9520: introduce attachments

### Patch Changes

- Updated dependencies [2ee9520]
    - @party-stack/schema@0.3.0
    - @party-stack/blobs@0.2.0

## 0.2.0

### Minor Changes

- 61724f7: actions

### Patch Changes

- Updated dependencies [61724f7]
    - @party-stack/schema@0.2.0

## 0.1.1

### Patch Changes

- Updated dependencies [611c3c0]
    - @party-stack/schema@0.1.1

## 0.1.0

### Minor Changes

- 020b42a: initial release

### Patch Changes

- Updated dependencies [020b42a]
    - @party-stack/schema@0.1.0
