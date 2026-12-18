# @party-stack/ontology-storage

## 0.7.0

### Minor Changes

- 4dc0dce: Runtime.make now requires a Scope and provides one scheduler per partition. Register deadline sources, then start the scheduler to share a native alarm or the default process timer. Sources retain their own deadlines and recovery state.

    Use scheduler.refresh after editing a deadline. The scheduler enlists one alarm update before the write commits. Adapters preserve the previous alarm on rollback. The default process timer uses afterCommit to install the physical wake.

### Patch Changes

- 1d51d10: Use makeOwnedBackend from /owned with a Runtime in scope. This replaces the storage constructor and removes the /storage entry point. Replace makeStorageOntologyBackend with makeOwnedBackend({ ir, ...adaptSdkHandlers({ ir, mutators, functions }) }). Omit the adapter for declarative actions. Start the scheduler once after installing all sources. Owned GC keeps its progress across restarts.

    SQLite storage now exposes its byte service for runtime construction. Supply a runtime to low-level Connect store and backend constructors in place of Tables.

    Use hasAttachments from ontology-spec/utils to skip blob root queries for object types without attachments. This keeps independent PostgreSQL writes concurrent.

- Updated dependencies [42bc399]
- Updated dependencies [4c8c912]
- Updated dependencies [1d51d10]
    - @party-stack/ontology-spec@0.11.0

## 0.6.1

### Patch Changes

- 549dba5: Copy built-in metadata rows without resolving the recursive schema for each field when the schema contains no attachment or encrypted handles.
- Updated dependencies [549dba5]
    - @party-stack/ontology-spec@0.10.1

## 0.6.0

### Minor Changes

- 9a54842: A backslash in a LIKE or ILIKE pattern makes the character after it literal: `50\%%` matches values that start with "50%", and `a\_b` matches only "a_b". Before, `%` and `_` were always wildcards and a backslash was an ordinary character, so a search could not match those characters literally. `escapeLike(text)`, exported from `@party-stack/ontology-spec/query` and `@party-stack/ontology-storage`, turns typed text into a pattern that matches it as typed.

    Every evaluator agrees: the reference evaluator, storage's matcher and index planner, the SQLite and PostgreSQL stores, the DuckDB compiler (`ESCAPE '\'`), and TanStack DB through the dependency patch. The Foundry adapter unescapes a pattern's literal start before sending it as an equality or a string range. Salesforce metadata search uses the shared matcher. Better Auth escapes the values in its `contains`, `starts_with`, `ends_with` and case-insensitive equality filters, so they no longer fall back to local filtering when a value holds `%` or `_`. Devtools no longer highlights escaped characters as wildcards.

    A pattern that relied on a backslash being literal must now double it: `a\\b`.

- 9a54842: A SQL query whose order is native but whose filter is not (a field without an index, say) no longer reads every row of its table. The store returns ordered batches under a `LIMIT`, and the tables layer filters them, reading on only while the window is short. A driver signals this with the new `DriverQueryResult.orderedBatch`; without it, an incomplete result still holds every candidate. On a device with a large cache, a 100-row window filtered on an unindexed field went from about 11 s to about 200 ms.

### Patch Changes

- a61a310: Index presence checks on top-level geopoints so SQL can apply an ordered page limit before returning rows. This avoids decoding the entire table to filter out missing coordinates.
- d92dccf: Expo replicas now read SQLite delivery pages asynchronously and yield while preparing rows. A newer view can replace an unpublished capture without any application configuration. Avoid redundant coverage scans, row reads and attachment updates when installing a new view.
- Updated dependencies [9a54842]
    - @party-stack/ontology-spec@0.10.0

## 0.5.4

### Patch Changes

- 125cee3: Declare `sideEffects` in package.json, so bundlers can drop the modules an app imports but doesn't use. `@party-stack/design-system` lists its CSS.
- Updated dependencies [125cee3]
    - @party-stack/ontology-spec@0.9.1

## 0.5.3

### Patch Changes

- Updated dependencies [38c2ef4]
- Updated dependencies [9724f3f]
    - @party-stack/ontology-spec@0.9.0

## 0.5.2

### Patch Changes

- 973aee5: Require Effect 4.1.
- Updated dependencies [973aee5]
    - @party-stack/ontology-spec@0.8.1

## 0.5.1

### Patch Changes

- ff24734: Leaner pushed-down aggregate requests. An ordered comparison against a literal guards its field against missing and null values only on the side a missing value could satisfy (`field < v`, `field <= v`), since storage orders them below every value; `field >= v` no longer carries a redundant presence check. Foundry aggregations reuse the query's own row count to drop empty interval buckets instead of always adding a second count.
- Updated dependencies [c566a0f]
    - @party-stack/ontology-spec@0.8.0

## 0.5.0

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

### Patch Changes

- Updated dependencies [404f0df]
- Updated dependencies [ff7d0b8]
- Updated dependencies [db0983d]
    - @party-stack/ontology-spec@0.7.0

## 0.4.5

### Patch Changes

- 50f272b: LOOKUP now accepts a MAP binding over a list of object references drawn from an input or context path, so `map(input, item -> lookup(item).property)` validates, executes in actions and queries, and keeps its property grants in definition projection. Foundry action rules that read a property of a list-of-objects parameter now convert to that mapping instead of failing the Ontology load.
- Updated dependencies [50f272b]
    - @party-stack/ontology-spec@0.6.0

## 0.4.4

### Patch Changes

- 87b9e57: Open a dynamic replica faster. Its first open reads only the Ontology descriptor's context to choose a storage partition (`pullContext`), instead of the whole selected definition, which the replica then read again through its metadata replica. Queries now read sibling subqueries at once instead of one after another, so a selection of several sources (such as a definition pull's object, link, action and value types) waits for the slowest read rather than for all of them in turn. `contextPartition` accepts anything with a `context`.
- Updated dependencies [87b9e57]
    - @party-stack/ontology-spec@0.5.3

## 0.4.3

### Patch Changes

- d3ac301: Load an ordered, limited subset from Foundry as only its window, in one request. Since the
  move to Effect-native replicas the adapter sent Foundry the filter alone, so a list of 100 rows
  fetched every object its filter matched.

    Foundry orders as storage does, checked against a live stack: strings by character code, case
    sensitively; a missing value lowest (first ascending, last descending); timestamps as instants.
    Rows that tie on every requested field come back in no particular order, so the adapter always
    ends the order with the primary key, which Foundry honours. A query that places a leading
    field's missing values the other way reads them as a second filtered segment, asked for only
    when the first does not fill the window. A cursor becomes a range filter (`throughCursor`, new
    in `@party-stack/ontology-storage`), so the next page is one request too.

    A filter Foundry answers with a superset (a `like` prefix, sent as a word prefix) returns one
    ordered page and says how far it read (`scannedThrough`); the backend fills the window from
    there. A property Foundry cannot sort, an order by a boolean or a list, and a later order field
    that places missing values where Foundry does not, load in full. A range comparison's guard against
    `null` no longer makes its filter a superset.

- d08dd62: The platform SHA-256 digest is used for inputs up to 64 MiB (was 8 MiB). A large Ontology's
  definition and contract signatures run to 10-20 MiB, and hashing one in portable JavaScript took
  about 12 seconds on Hermes; the platform digest takes a fraction of a second.
- a4219bc: A replica's status no longer measures what it stores. Usage is its own request.

    Every status computation measured the object cache by reading, decoding and re-encoding every cached row of every object type, and the status is recomputed on each change while something follows it: the system ontology's `Replica` row, a sync indicator, devtools. With ~3k cached objects of ~110 properties that was about a second of work per change on a phone, repeated all through a load.

    - **Breaking:** `ReplicaStatus` no longer has `cache` or `capacity`. They are a `ReplicaUsage` (cache bytes by object type, the attachment cache, budgets and platform capacity), measured when asked for: `replica.usage` on a replica, and for the replica a view syncs through, a `replicaUsage()` query function on the system ontology (`ontology.system.queryFunctions.replicaUsage()`), served through the same resource as the `Replica` row. The devtools Storage tab measures when it opens a source and on Refresh.
    - Sizes are measured where the rows are stored, without reading or decoding them: `Tables` gains `storedBytes(tables)` (drivers may implement `dataBytes`; SQLite and PostgreSQL sum in the database), and `tableUsage` uses it unless given a custom `size`. Cache budgets (`cache.objects.maxBytes`) measure the same way.
    - The `Replica` status row is written from one status computation per change, and skips storage when the row is unchanged.

- 96eccdb: SQLite writes a `putMany` batch in a few statements instead of two or more per row.

    Each row of a batch took its own `INSERT`, and each unique index a `SELECT` per row to check its value was free. Installing ~3k loaded objects made ~9.5k statements (the rows, their retention records, and the primary-key probes); on a phone every statement is a native call that is prepared on its own, and they took most of the install.

    Drivers may now implement `putMany` (several rows in one request) and `owners` (which rows hold any of a list of unique values). When a batch has distinct keys, claims each unique value once, and no other stored row owns one of them, the rows go in multi-row inserts and each unique index is checked with one query per batch. Any other batch is written row by row as before, so conflicts are reported exactly as they were. SQLite implements both; PostgreSQL keeps per-row writes under its coordination locks.

    How much one statement carries is set by the new `maxParameters` option of the SQL tables (`make({ maxParameters })`). It defaults to 96 bound parameters (24 rows an insert), which every supported engine accepts. The Expo and Node runtimes set 900, so a replica's 128-row page is one insert: the same install makes about 500 statements, 48 of them inserts.

- 146a569: The storage value codec reads and writes timestamps without Temporal's parser and formatter where it can prove the same result, and the path from a replica to a collection has spans where it had none.

    - A stored row is decoded and encoded many times on its way through a replica, and a wide row holds dozens of timestamps. An instant written at second or exact millisecond precision is now parsed with the engine's own date code, checked against the exact text; an ISO calendar date is built from its digits; an instant in years 0000 to 9999 is formatted from its epoch value. Any other text, and every invalid one, still goes to Temporal. The stored format is unchanged, byte for byte.
    - New spans: `Replica.observe.read` (a full read of an observed subset: the first batch, or a repair after a missed commit or a change under a window), and `Ontology.collection.compare` and `Ontology.collection.commit` under `Ontology.collection.publish` (choosing what changed, and the collection's own commit with its indexes and live queries).

## 0.4.2

### Patch Changes

- b2c7d07: SQLite storage reads several rows with one statement (`getMany`, and the rows a batched write replaces) instead of one statement per row. Each statement is a native call on mobile; installing a large Ontology's metadata made tens of thousands of single-row reads, now a few hundred.
- 6bf1653: SQLite storage keeps one native index per index name, shared by every table with an index of that name, instead of one per table. Every table lives in the same SQLite table, and SQLite evaluates each of its indexes on every write and statement prepare, so writes slowed with the number of tables: a replica of a large Ontology (~1.2k object types, so ~2.5k indexes) spent ~15 ms per row write and seconds per startup. Storage written by an older version is migrated once when it opens. SQLite unique indexes are now enforced by the write path, which probes them before inserting as it already did before updating. PostgreSQL is unchanged.
- Updated dependencies [3f602c2]
    - @party-stack/ontology-spec@0.5.2

## 0.4.1

### Patch Changes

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

- Updated dependencies [a8e5856]
    - @party-stack/ontology-spec@0.5.1

## 0.4.0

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

## 0.3.1

### Patch Changes

- Updated dependencies [d83db65]
    - @party-stack/ontology-spec@0.4.0

## 0.3.0

### Minor Changes

- bba940a: Fix demand failing with "Index values must be queryable scalars" when a filter checks a list property for a missing value (for example `isUndefined(token.allowedFormIds)`). Since 0.2.2, such checks pushed down exactly, and lazy query indexes then requested a scalar index on the list. `indexesForQuery(query, ir, objectType)` now takes the object type and fits each index to the property: a scalar index for a scalar (missing-value checks included), an element index for `contains`, and a size index for a list. It never requests a scalar index for a list or struct.

    New list size indexes (`{ name, field, size: true }`) key each row once by its list's element count, and a missing list by the missing value. One index answers a list's `isUndefined`, `ne(list, undefined)` and every `length` comparison, in memory, IndexedDB and SQL storage, instead of scanning rows. The planner also negates comparisons under `not`, so `not(isUndefined(list))` uses the same index.

- 400f04c: **Breaking:** storage filters are now ontology-spec expressions. `Query.where` is a spec `Expression` from a validated subset over the `row` binding (`rowBinding`): row fields (`getAt` paths), literals, `length` of a field, eq/ne/lt/lte/gt/gte, `in` with a literal list, `contains`, `like`/`ilike`, and/or/not. The separate `Predicate` AST (`{ op, left, right }`) and its `Operand` type are removed; use the `Filter` type. The `eq`, `inArray`, `and`, … helpers keep their signatures and now build spec expressions, and `filterOperand`, `filterField`, `inValues`, `rebindFilter` and `mapFilterFields` read or rewrite them. `isEmpty` is removed: use `eq(length(field("tags")), 0)`, which also matches a missing list.

    Spec `length` now lowers to storage `length` for any comparison and bound, on list and string fields, instead of only as an emptiness test rewritten to `isEmpty`. A list with a size index answers every `length` comparison from that index in memory, IndexedDB and SQL storage. Without one, SQL storage compiles an emptiness test (`= 0`, `> 0`, …) from the list's multi-entry projection with `json_array_length`, and memory and IndexedDB storage evaluate `length` on rows; string lengths are always evaluated on rows. Foundry sends `length(array) == 0` (and `< 1`, `<= 0`) as `isNull`, and `> 0` (`>= 1`) as its negation, both exact.

    `compileObjectSubset` now validates and normalizes a subset's filter into the storage subset instead of translating it, and `objectSubset` and policy planning embed storage filters back into spec subsets by renaming the binding. Replicas drop persisted coverage and action-retention records whose filters predate this format when they open.

## 0.2.2

### Patch Changes

- b9eb3bd: Missing-value and empty-list checks push down exactly instead of forcing query-result demand. `isUndefined`/`isNull` work on every field type, including lists and structs. The query language gains a `length` expression (lists and strings; a missing value has length 0, as in TanStack DB), and TanStack's `length(list)` passes through to it. Storage accepts `length` only as an emptiness test (`length(list)` compared with 0 or 1), which it lowers to "missing or empty" with a new `isEmpty` predicate; other uses still need query-result demand.

    Foundry filters were checked against the search API and corrected: `like`/`ilike` no longer sends term searches that dropped rows for substrings inside words, or leading wildcards that failed with a server error; a pattern that starts with a word is sent as a token-prefix wildcard. Ranges, `ne` and negations of exact filters are now sent exactly, and on arrays `isNull` answers "missing or empty".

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

- dfefbac: Speed up opening large definitions, especially on mobile JavaScript engines.

    - Cache definition signatures, definition hashes and compiled Effect codecs per
      definition object. Opening one route previously recomputed them for the server,
      replica, policy and every view. Definitions must not be mutated after use.
    - Decode persisted values with a single-pass validating decoder instead of a
      recursive Schema union. The accepted version-2 format is unchanged.
    - Same-runtime local clients share the server's validated description, and
      serialized clients no longer re-encode and decode a Describe response that the
      RPC client already decoded. Caller-retained descriptions are still copied.
    - The replica partition catalog reuses decoded records and skips rewriting an
      unchanged retained definition when a route reopens.

    A local benchmark opening a 74-object-type, 189-action Foundry definition through
    `localClient` dropped from about 420 ms to 230 ms for the first view, 437 ms to
    190 ms after a restart, and 184 ms to 40 ms for an additional view.

- Updated dependencies [b9eb3bd]
- Updated dependencies [dfefbac]
    - @party-stack/ontology-spec@0.3.1

## 0.2.1

### Patch Changes

- Updated dependencies [501b4a5]
    - @party-stack/ontology-spec@0.3.0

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

- 92480df: Add Effect-based transactional Tables with portable JavaScript/bigint/Temporal values,
  native SQL / user-space IndexedDB indexes, subset queries, and separate sparse-overlay composition.
  Provide IndexedDB, in-memory, and SQLite/PostgreSQL implementations with a shared conformance contract.
  Add an opt-in Effect library build/TypeScript preset and workspace development tooling.

    Port these experimental packages to ontology-storage, sql-ontology-storage, and
    indexeddb-ontology-storage. Add an ontology-derived object API with generated codecs,
    primary-key derivation, validated scalar paths, definition-drift guards, and native
    transactions. Keep the raw engine under explicit infrastructure exports. Document
    independent attachment-byte and replica-row retention without adding automatic GC.

    Allow storage models to derive codecs directly from ontology IR while retaining
    generated schemas for statically typed models.

- 99f5c47: Consolidate native blob metadata in ontology-storage and remove the separate blobs
  package and unused TanStack metadata collection. Maintain schema-derived attachment
  references with object and replica transactions, distinguish identity retention
  from byte pins, and collect unreferenced staged uploads/metadata after a configurable
  orphan grace. Add scoped file-backed reads and atomic receipt binding with durable
  recovery when local mapping conflicts.

### Patch Changes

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

- Updated dependencies [92480df]
- Updated dependencies [9298a20]
- Updated dependencies [05420e3]
    - @party-stack/ontology-spec@0.2.0
