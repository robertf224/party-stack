# @party-stack/foundry-ontology

## 0.24.0

### Minor Changes

- 8728691: Foundry actions are now applied with their request ID as Foundry's `idempotencyKey`, so a retried action is applied at most once, and the Foundry backend declares `supportsIdempotency`. A replica now retries an action whose outcome is unknown, such as one interrupted by a timeout, instead of blocking it until someone acknowledges it. When an earlier attempt already applied the action (`ApplyActionAlreadyCompleted`), the action commits and every modeled type is read back. When an earlier attempt is still running (`ApplyActionAlreadyStarted`), the action is retried. A request ID that isn't a UUID is sent as a UUID derived from it. The OSDK packages move to their latest versions, and the new Foundry parameter and function types (time series references, interface object sets, principals, vectors and others) are read into the meta ontology.
- 42bc399: Pass a `File`, `Blob` or reusable handle to a function's attachment parameters, including list elements and struct fields. Function inputs share action validation and multipart HTTP transport. Workers stream uploads with the call. Use the `functionParameter` target to stage a reusable file when the parameter has one attachment type. Regenerate ontology types to use the new input signatures. Function calls accept an optional abort signal.

    Backends can consume byte sources in the optional third argument to `executeFunction`. Foundry queries receive attachment IDs or media references and can reuse IDs from action receipts. Use separate handles for attachment and media fields. Foundry doesn't yet encode attachments inside unions or results.

### Patch Changes

- Updated dependencies [8728691]
- Updated dependencies [42bc399]
- Updated dependencies [4c8c912]
- Updated dependencies [4dc0dce]
- Updated dependencies [4dc0dce]
- Updated dependencies [1d51d10]
    - @party-stack/foundry-client@0.4.2
    - @party-stack/ontology-spec@0.11.0
    - @party-stack/ontology-backend@0.11.0
    - @party-stack/ontology@0.30.0
    - @party-stack/icons-blueprint@0.3.0
    - @party-stack/runtime@0.8.0
    - @party-stack/ontology-storage@0.7.0
    - @party-stack/connect@0.6.0

## 0.23.3

### Patch Changes

- 549dba5: Batch exact action ID lookups, load defaults alongside full metadata, and skip unrelated inverse link requests for bounded object selections.
- Updated dependencies [549dba5]
- Updated dependencies [549dba5]
    - @party-stack/ontology-storage@0.6.1
    - @party-stack/ontology-spec@0.10.1
    - @party-stack/connect@0.5.4
    - @party-stack/ontology@0.29.2
    - @party-stack/ontology-backend@0.10.6
    - @party-stack/runtime@0.7.11

## 0.23.2

### Patch Changes

- 9a54842: A case-sensitive LIKE prefix (`like "Gol%"`) is sent to Foundry exactly, as a string range, instead of as a looser word prefix that the replica pages through and rechecks. A pattern that continues after its literal start is narrowed by that range. A search that ignores the case of its first letter can send `like "Gol%" or like "gol%"`: two exact ranges in one request. ILIKE is sent as a word prefix, as before.
- 9a54842: A window ordered with missing values last, such as a title search with empty titles last, no longer asks Foundry separately for the rows missing that field when its filter cannot match them: a `like`, equality, `>` or `>=` on the field, or a `not` null check. A search with fewer results than its limit now takes one request instead of two.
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
    - @party-stack/foundry-client@0.4.1
    - @party-stack/icons-blueprint@0.2.2

## 0.23.1

### Patch Changes

- Updated dependencies [8d41be5]
- Updated dependencies [47380d7]
- Updated dependencies [67af9f5]
    - @party-stack/ontology@0.29.0
    - @party-stack/ontology-backend@0.10.4
    - @party-stack/connect@0.5.2

## 0.23.0

### Minor Changes

- 240fa8f: Send filters, groupings and measures on struct fields to Foundry, for fields of struct properties the IR declares. Reads now send missing-value checks, `like` word prefixes and, where Foundry compares the field exactly, `eq`, `in`, ranges, a `like` without wildcards as `eq` and their negations, with Foundry's struct-field identifier, instead of loading a superset and filtering it locally. Aggregates group by, filter on and measure struct fields instead of refusing them.

    Foundry compares a string struct field exactly only when it has the Selectable render hint: without it `eq` and `in` match no row and ranges compare word tokens, with no error. The adapter reads an object type's render hints from Foundry the first time a filter compares one of its string struct fields, keeps a successful answer, and waits a minute after a failure before asking again. Comparisons on a string struct field without the hint stay local, as before, a `like` without wildcards on one goes as its word prefix, and an aggregate that needs one is refused. Numbers and timestamps compare exactly without the hint; booleans weren't checked, so they need it as strings do. Mark string struct fields you filter by Selectable to have those comparisons run in Foundry. Watches still keep struct-field filters local.

## 0.22.5

### Patch Changes

- 125cee3: Declare `sideEffects` in package.json, so bundlers can drop the modules an app imports but doesn't use. `@party-stack/design-system` lists its CSS.
- Updated dependencies [125cee3]
    - @party-stack/connect@0.5.1
    - @party-stack/foundry-client@0.4.1
    - @party-stack/icons-blueprint@0.2.2
    - @party-stack/ontology-backend@0.10.3
    - @party-stack/ontology-spec@0.9.1
    - @party-stack/ontology-storage@0.5.4
    - @party-stack/ontology@0.28.4
    - @party-stack/runtime@0.7.9

## 0.22.4

### Patch Changes

- d31ef53: Foundry's backend prepares and submits actions, uploads attachments, reads attachment content and metadata, and runs functions as Effects that fail with typed `BackendError`s, rather than throwing them from Promise code to be caught and classified again. A missing attachment target is now `InvalidRequest`, and a media target outside an action is `NotImplemented`; both used to be reported as retryable `Unavailable`. A function's parameters that can't be encoded are `InvalidRequest`.
- 24dbbfc: Move the Foundry object-set watcher into `@party-stack/foundry-client`, at `@party-stack/foundry-client/object-set-watcher` and `@party-stack/foundry-client/object-set-watcher/callback`. `@party-stack/foundry-object-set-watcher` is no longer published. The watcher still opens its WebSocket with the client's `createWebSocket`, and reads and writes it through Effect's `Socket.fromWebSocket` instead of its own event listeners; a WebSocket that opens after its watch was cancelled is still closed. `effect` is a peer dependency of foundry-client, used only by the watcher.
- Updated dependencies [24dbbfc]
- Updated dependencies [64cdb0b]
    - @party-stack/foundry-client@0.4.0
    - @party-stack/connect@0.5.0
    - @party-stack/icons-blueprint@0.2.1
    - @party-stack/ontology@0.28.3
    - @party-stack/ontology-backend@0.10.2
    - @party-stack/ontology-spec@0.9.0
    - @party-stack/ontology-storage@0.5.3
    - @party-stack/runtime@0.7.8

## 0.22.3

### Patch Changes

- 38c2ef4: Drop the `@bobbyfidz/panic` dependency. Failed checks throw the same errors as before.
- Updated dependencies [38c2ef4]
- Updated dependencies [9724f3f]
    - @party-stack/foundry-client@0.3.2
    - @party-stack/foundry-object-set-watcher@0.6.3
    - @party-stack/ontology@0.28.2
    - @party-stack/ontology-spec@0.9.0
    - @party-stack/connect@0.4.12
    - @party-stack/icons-blueprint@0.2.1
    - @party-stack/ontology-backend@0.10.2
    - @party-stack/ontology-storage@0.5.3
    - @party-stack/runtime@0.7.8

## 0.22.2

### Patch Changes

- 973aee5: Require Effect 4.1.
- Updated dependencies [973aee5]
    - @party-stack/connect@0.4.11
    - @party-stack/foundry-object-set-watcher@0.6.2
    - @party-stack/ontology@0.28.1
    - @party-stack/ontology-backend@0.10.1
    - @party-stack/ontology-spec@0.8.1
    - @party-stack/ontology-storage@0.5.2
    - @party-stack/runtime@0.7.7
    - @party-stack/foundry-client@0.3.1
    - @party-stack/icons-blueprint@0.2.1

## 0.22.1

### Patch Changes

- ff24734: Leaner pushed-down aggregate requests. An ordered comparison against a literal guards its field against missing and null values only on the side a missing value could satisfy (`field < v`, `field <= v`), since storage orders them below every value; `field >= v` no longer carries a redundant presence check. Foundry aggregations reuse the query's own row count to drop empty interval buckets instead of always adding a second count.
- Updated dependencies [74f7bc4]
- Updated dependencies [ff24734]
- Updated dependencies [c566a0f]
    - @party-stack/ontology-backend@0.10.0
    - @party-stack/ontology-storage@0.5.1
    - @party-stack/ontology-spec@0.8.0
    - @party-stack/ontology@0.28.0
    - @party-stack/connect@0.4.10
    - @party-stack/foundry-client@0.3.1
    - @party-stack/foundry-object-set-watcher@0.6.1
    - @party-stack/icons-blueprint@0.2.1
    - @party-stack/runtime@0.7.6

## 0.22.0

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

- 524a667: Read objects and aggregates through Foundry's object-set endpoints (`objectSets/loadObjects` and `objectSets/aggregate`) instead of the per-type `search` and `aggregate` endpoints. Requests send the same filter as a filtered base object set, so results are unchanged; object sets also compose search-arounds, set operations and derived properties.
- Updated dependencies [404f0df]
- Updated dependencies [ff7d0b8]
- Updated dependencies [db0983d]
    - @party-stack/ontology-spec@0.7.0
    - @party-stack/ontology-storage@0.5.0
    - @party-stack/ontology-backend@0.9.0
    - @party-stack/ontology@0.27.0
    - @party-stack/connect@0.4.9
    - @party-stack/runtime@0.7.5

## 0.21.15

### Patch Changes

- 50f272b: LOOKUP now accepts a MAP binding over a list of object references drawn from an input or context path, so `map(input, item -> lookup(item).property)` validates, executes in actions and queries, and keeps its property grants in definition projection. Foundry action rules that read a property of a list-of-objects parameter now convert to that mapping instead of failing the Ontology load.
- Updated dependencies [50f272b]
    - @party-stack/ontology-spec@0.6.0
    - @party-stack/ontology-storage@0.4.5
    - @party-stack/ontology-backend@0.8.4
    - @party-stack/connect@0.4.8
    - @party-stack/ontology@0.26.5
    - @party-stack/runtime@0.7.4

## 0.21.14

### Patch Changes

- Updated dependencies [f72f140]
    - @party-stack/ontology@0.26.4

## 0.21.13

### Patch Changes

- 4db15a8: Report Foundry's "not found" for object, link and action types, properties and parameters as "Foundry couldn't find this. It may have changed, or you may not have access.", since Foundry hides what a user can't see rather than refusing it. A property used in a way Foundry doesn't allow now says so.
- Updated dependencies [23654df]
- Updated dependencies [87b9e57]
    - @party-stack/ontology-backend@0.8.3
    - @party-stack/ontology-storage@0.4.4
    - @party-stack/ontology-spec@0.5.3
    - @party-stack/connect@0.4.7
    - @party-stack/ontology@0.26.3
    - @party-stack/runtime@0.7.3

## 0.21.12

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

- f79f99b: Reading query function types by name leaves out a name Foundry does not know (`QueryNotFound`)
  instead of failing the whole read, as a lookup of a missing object or action type already did.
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

## 0.21.11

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

## 0.21.10

### Patch Changes

- Updated dependencies [42fe34d]
- Updated dependencies [a487c50]
    - @party-stack/ontology-backend@0.8.0
    - @party-stack/ontology@0.26.0
    - @party-stack/connect@0.4.4

## 0.21.9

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
    - @party-stack/ontology-storage@0.4.1
    - @party-stack/ontology-backend@0.7.0
    - @party-stack/ontology@0.25.0
    - @party-stack/runtime@0.7.0
    - @party-stack/connect@0.4.3

## 0.21.8

### Patch Changes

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

- Updated dependencies [babd85a]
    - @party-stack/ontology-spec@0.5.0
    - @party-stack/ontology-backend@0.6.0
    - @party-stack/ontology@0.24.0
    - @party-stack/ontology-storage@0.4.0
    - @party-stack/connect@0.4.2
    - @party-stack/runtime@0.6.3

## 0.21.7

### Patch Changes

- 2d9166f: Load Foundry metadata link types in batches. Loading every link type now lists object types once and fetches their outgoing link types 100 object types per request, instead of one request per object type; link types for named object types come with their batched full metadata. In an ontology with 88 object types, a full link type load went from 90 requests to 3.
    - @party-stack/ontology@0.23.7

## 0.21.6

### Patch Changes

- Updated dependencies [0f3d26a]
    - @party-stack/ontology-backend@0.5.0
    - @party-stack/ontology@0.23.6
    - @party-stack/connect@0.4.1

## 0.21.5

### Patch Changes

- 31c8383: Submission criteria and OMS action metadata loads now reach Foundry's ontology metadata service through the client's own `fetch`. conjure-lite ignores `fetch`, so a client whose credentials live in it, such as an authenticated-egress or SharedWorker connection client, used to send the submission-criteria request anonymously. The context also passed that client's rejecting `tokenProvider`. Both call sites now share one context: `fetchFn` only, on the Foundry origin.
- 42aab8f: Foundry metadata ActionType searches ordered by `displayName` with a limit now ask Foundry for that order and stop paging once the window is filled. They then load full metadata and OMS metadata only for those rows, so the cost is proportional to the limit rather than to the ontology. The backend reports the leading window as the fulfilled subset. If Foundry's order ever disagrees with the local engine's, it falls back to the full scan.

    The `contains` prefilter no longer drops matches:

    - Terms made only of stopwords (`at`, `in`, `to`, ...) are no longer sent to Foundry, which matched nothing for them.
    - Case-insensitive `ilike` on `name` stays local, because Foundry only searches the kebab-case API name.
    - Patterns containing `_` or `\` now send their literal parts instead of disabling the prefilter.

- Updated dependencies [94fe53b]
- Updated dependencies [eabf393]
    - @party-stack/connect@0.4.0
    - @party-stack/ontology-backend@0.4.0
    - @party-stack/ontology@0.23.5

## 0.21.4

### Patch Changes

- Updated dependencies [d83db65]
    - @party-stack/ontology-spec@0.4.0
    - @party-stack/connect@0.3.3
    - @party-stack/ontology@0.23.4
    - @party-stack/ontology-backend@0.3.2
    - @party-stack/ontology-storage@0.3.1
    - @party-stack/runtime@0.6.2

## 0.21.3

### Patch Changes

- Updated dependencies [22939ac]
    - @party-stack/ontology@0.23.3

## 0.21.2

### Patch Changes

- Updated dependencies [7f13a4d]
    - @party-stack/ontology-backend@0.3.1
    - @party-stack/connect@0.3.2
    - @party-stack/ontology@0.23.2

## 0.21.1

### Patch Changes

- 6038606: Fix an action freezing a client by downloading whole object types it never read. When a receipt named a type without specific objects, confirmation read back that entire type, for every such type. Foundry receipts without edits named every type in the ontology, so one action on a broad ontology could download types of hundreds of thousands of objects.

    A receipt now never loads data no reader asked for. For a type named without keys, the replica marks that type's stored coverage stale, so a later demand reloads it, and reads back only the subsets readers demand right now, so the action's effects still show without a gap. History recovery no longer reads whole types either.

    The Foundry adapter always requests an action's edits, so a response without edits now means the action changed nothing (for example, an action with no logic), and nothing is read back.

    - @party-stack/ontology@0.23.1

## 0.21.0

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

## 0.20.3

### Patch Changes

- 1ba3472: Watch failures now keep Foundry's reported reason in the error message and cause.
  A rejected object-set subscription fails with a non-retryable `InvalidRequest`,
  and QoS fails as retryable `RateLimited` with a two-minute `retryAfterMs`, so
  replicas stop reconnecting to watches that cannot succeed.
- f875075: Rejected object-set subscriptions are classified by Foundry's error code:
  `PERMISSION_DENIED` (for example `ApiUsageDenied`) fails as `Forbidden` and
  `NOT_FOUND` as `NotFound`, both still non-retryable. The error message includes
  the code, so apps can tell a permission problem apart from an unsupported object set.
- 40a3627: A subscription Foundry rejects as `UNAUTHORIZED` (an expired access token) fails as `Unauthenticated` instead of a terminal `InvalidRequest`, so replicas renew the credential through the connection and reopen the watch rather than falling back to polling for the rest of the session.
- b9eb3bd: Missing-value and empty-list checks push down exactly instead of forcing query-result demand. `isUndefined`/`isNull` work on every field type, including lists and structs. The query language gains a `length` expression (lists and strings; a missing value has length 0, as in TanStack DB), and TanStack's `length(list)` passes through to it. Storage accepts `length` only as an emptiness test (`length(list)` compared with 0 or 1), which it lowers to "missing or empty" with a new `isEmpty` predicate; other uses still need query-result demand.

    Foundry filters were checked against the search API and corrected: `like`/`ilike` no longer sends term searches that dropped rows for substrings inside words, or leading wildcards that failed with a server error; a pattern that starts with a word is sent as a token-prefix wildcard. Ranges, `ne` and negations of exact filters are now sent exactly, and on arrays `isNull` answers "missing or empty".

- 40a3627: Watches can report row changes instead of only invalidating. An adapter's watch may
  emit `{ changes }` with `put` (the complete row), `exit` (left the subset; the replica
  reads it back by primary key to tell a change from a deletion) and `delete`. The
  replica applies them without reloading the subset, but holds them while one of its own
  actions is in flight or awaiting read-back, and reloads instead.

    Foundry watches report object updates as puts (Foundry sends every property with a
    value) and removals as exits. Reference updates and anything that cannot be decoded
    remain invalidation hints.

- Updated dependencies [40a3627]
- Updated dependencies [b9eb3bd]
- Updated dependencies [403708c]
- Updated dependencies [dfefbac]
- Updated dependencies [40a3627]
- Updated dependencies [40a3627]
- Updated dependencies [cc43c56]
- Updated dependencies [40a3627]
- Updated dependencies [a0edd43]
    - @party-stack/connect@0.3.0
    - @party-stack/ontology-spec@0.3.1
    - @party-stack/ontology-storage@0.2.2
    - @party-stack/ontology@0.22.2
    - @party-stack/ontology-backend@0.2.2
    - @party-stack/runtime@0.6.0
    - @party-stack/foundry-object-set-watcher@0.6.1

## 0.20.2

### Patch Changes

- @party-stack/ontology@0.22.1

## 0.20.1

### Patch Changes

- Updated dependencies [501b4a5]
    - @party-stack/ontology-spec@0.3.0
    - @party-stack/ontology@0.22.0
    - @party-stack/connect@0.2.1
    - @party-stack/ontology-backend@0.2.1
    - @party-stack/ontology-storage@0.2.1
    - @party-stack/runtime@0.5.1

## 0.20.0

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
    - @party-stack/foundry-object-set-watcher@0.6.0
    - @party-stack/connect@0.2.0
    - @party-stack/ontology-spec@0.2.0
    - @party-stack/foundry-client@0.3.1
    - @party-stack/icons-blueprint@0.2.1

## 0.19.0

### Minor Changes

- 4823958: Align Expo runtime dependencies on SDK 57 and provide a required Expo Blob/File polyfill. Hash Expo storage names, and verify idempotent cleanup closes SQLite before deletion.

    Expose optional awaitable collection refresh utilities and implement full Foundry snapshot refresh, preserving subscriptions and propagating failures. Use fresh committed snapshots for operation acknowledgement when edit history is unavailable.

    Upgrade TanStack DB and integrations to their latest releases and adapt persistence adapters and coordination to explicit storage targets.

### Patch Changes

- Updated dependencies [4823958]
    - @party-stack/connections@0.3.2
    - @party-stack/oauth@0.3.2
    - @party-stack/ontology@0.20.0
    - @party-stack/runtime@0.4.2

## 0.18.1

### Patch Changes

- bf65731: Migrate workspace builds and checks to Vite+ and TypeScript 7, with shared library and TanStack Start configuration packages. Preserve unbundled ESM library outputs and declarations, enable React Compiler for Start apps, and update React Table to v9.

    Clean up lint findings across packages, fix HTTP header normalization, enable automatic indexing for local collections, and migrate Devtools live queries to the current TanStack DB API. Ontology generation no longer depends on Prettier; generated files retain their existing header and can be formatted by the consuming project.

    Update the Vite React plugins and their React Compiler integration, and test React libraries and example apps against React 19.3.

- Updated dependencies [bf65731]
    - @party-stack/connections@0.3.1
    - @party-stack/errors@0.2.1
    - @party-stack/foundry-client@0.3.1
    - @party-stack/foundry-object-set-watcher@0.5.2
    - @party-stack/icons-blueprint@0.2.1
    - @party-stack/oauth@0.3.1
    - @party-stack/ontology@0.19.1
    - @party-stack/runtime@0.4.1

## 0.18.0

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

## 0.17.0

### Minor Changes

- b792b73: Add an optional `refetchInterval` to the Foundry meta ontology backend adapter and expose it as `metaRefetchInterval` on metadata-only ontology routes. Forward the interval to the shared metadata, action type, and query function type query collections. Set an interval in milliseconds to poll for metadata updates, or `false` to disable polling. Route configuration applies when the installation opens the meta ontology through `openMetaOntology`.

## 0.16.2

### Patch Changes

- b228345: Preserve word and namespace boundaries when converting Foundry action API names between kebab-case and provider-neutral camelCase names.

## 0.16.1

### Patch Changes

- 578cd26: Preserve OMS string constraints and labeled suggestions on action struct fields, including fields inside optional lists of structs and optional or list string fields.

## 0.16.0

### Minor Changes

- 43dd60e: Add provider-neutral icon descriptors, canonical provider mappings and renderers, and ontology icon metadata conversion for Foundry and Salesforce.

### Patch Changes

- Updated dependencies [43dd60e]
    - @party-stack/icons-blueprint@0.2.0
    - @party-stack/ontology@0.18.0

## 0.15.0

### Minor Changes

- 0e5e6d3: add non-live backend adapter mode for request-scoped ontology operations

### Patch Changes

- Updated dependencies [0e5e6d3]
    - @party-stack/ontology@0.17.0

## 0.14.15

### Patch Changes

- d1a1805: Upgrade the TanStack DB ecosystem, including DB 0.9.2, React DB 0.4.1, query DB collection 1.2.15, and SQLite persistence 0.2.23. Foundry and remote subset loads now propagate cancellation without sharing abortable transports.
- Updated dependencies [d1a1805]
    - @party-stack/connections@0.2.7
    - @party-stack/oauth@0.2.7
    - @party-stack/ontology@0.16.8
    - @party-stack/runtime@0.3.7

## 0.14.14

### Patch Changes

- 3816870: require object params that are mutation targets

## 0.14.13

### Patch Changes

- 44c26f3: properly handle nested object refs

## 0.14.12

### Patch Changes

- Updated dependencies [c545376]
    - @party-stack/ontology@0.16.7

## 0.14.11

### Patch Changes

- 316b641: Downgrade TanStack DB and its adapters to the versions used by the working Streamline development environment.
- Updated dependencies [316b641]
    - @party-stack/connections@0.2.6
    - @party-stack/oauth@0.2.6
    - @party-stack/ontology@0.16.6
    - @party-stack/runtime@0.3.6

## 0.14.10

### Patch Changes

- 6e2e337: downgrade db deps
- Updated dependencies [6e2e337]
    - @party-stack/connections@0.2.5
    - @party-stack/ontology@0.16.5
    - @party-stack/runtime@0.3.5
    - @party-stack/oauth@0.2.5

## 0.14.9

### Patch Changes

- ccf3bcd: Fix generated CurrentTime override serialization across bundled module instances.

## 0.14.8

### Patch Changes

- cd0b360: improve salesforce integration, fix outbox settlement + handle missing pks
- Updated dependencies [cd0b360]
    - @party-stack/ontology@0.16.4
    - @party-stack/oauth@0.2.4
    - @party-stack/connections@0.2.4
    - @party-stack/runtime@0.3.4

## 0.14.7

### Patch Changes

- 81d897a: update db deps + start handling contains pushdown in foundry
- d2e1dbd: clarify attachment id contract + fix foundry impl
- Updated dependencies [81d897a]
- Updated dependencies [d2e1dbd]
    - @party-stack/connections@0.2.3
    - @party-stack/ontology@0.16.3
    - @party-stack/runtime@0.3.3
    - @party-stack/oauth@0.2.3

## 0.14.6

### Patch Changes

- 07bf6ce: make struct fields properly optional on object types

## 0.14.5

### Patch Changes

- 1d842ab: fix optionals in foundry generation

## 0.14.4

### Patch Changes

- 98faee7: fix authoritative action param resolution, foundry codec issues, and foundry sync resolution
- Updated dependencies [98faee7]
    - @party-stack/ontology@0.16.2

## 0.14.3

### Patch Changes

- c366eb9: fix foundry user loading, null handling, and object-set-watcher crashes
- Updated dependencies [c366eb9]
    - @party-stack/foundry-object-set-watcher@0.5.1
    - @party-stack/ontology@0.16.1

## 0.14.2

### Patch Changes

- Updated dependencies [2538365]
    - @party-stack/ontology@0.16.0

## 0.14.1

### Patch Changes

- 9eca335: Include function-backed Foundry actions in ontology pulls.

## 0.14.0

### Minor Changes

- 81d84bb: Rename expression inputs to `inputReference`, promote UUID and current-time expressions to direct variants, convert Foundry list-of-struct action assignments with backend-neutral map and struct expressions, and safely apply structured property changes to sparse objects.

### Patch Changes

- Updated dependencies [81d84bb]
    - @party-stack/foundry-object-set-watcher@0.5.0
    - @party-stack/ontology@0.15.0

## 0.13.0

### Minor Changes

- 05ff1a7: add server-authoritative validation hooks

### Patch Changes

- Updated dependencies [05ff1a7]
    - @party-stack/ontology@0.14.0

## 0.12.2

### Patch Changes

- Updated dependencies [8791727]
    - @party-stack/ontology@0.13.2

## 0.12.1

### Patch Changes

- Updated dependencies [52d8adc]
    - @party-stack/ontology@0.13.1
    - @party-stack/runtime@0.3.2
    - @party-stack/connections@0.2.2
    - @party-stack/oauth@0.2.2

## 0.12.0

### Minor Changes

- 07fbbce: Convert Foundry OMS parameter prefills into provider-neutral action defaults and preserve string constraints and suggestions.

### Patch Changes

- Updated dependencies [07fbbce]
    - @party-stack/ontology@0.13.0

## 0.11.1

### Patch Changes

- 45bcf88: upgrade tanstack db deps
- Updated dependencies [45bcf88]
    - @party-stack/connections@0.2.1
    - @party-stack/ontology@0.12.1
    - @party-stack/runtime@0.3.1
    - @party-stack/oauth@0.2.1

## 0.11.0

### Minor Changes

- b8fb08e: node runtime + add meta ontology to installations

### Patch Changes

- Updated dependencies [b8fb08e]
    - @party-stack/ontology@0.12.0

## 0.10.0

### Minor Changes

- 33f6858: auth + connections

### Patch Changes

- Updated dependencies [33f6858]
    - @party-stack/foundry-object-set-watcher@0.4.0
    - @party-stack/foundry-client@0.3.0
    - @party-stack/connections@0.2.0
    - @party-stack/ontology@0.11.0
    - @party-stack/runtime@0.3.0
    - @party-stack/errors@0.2.0
    - @party-stack/oauth@0.2.0

## 0.9.0

### Minor Changes

- 46268bc: Keep collection readiness helpers internal, scope action refresh metadata to remote ontology, and derive secured schema projection directly from policy configuration.

### Patch Changes

- Updated dependencies [46268bc]
    - @party-stack/ontology@0.10.0

## 0.8.1

### Patch Changes

- bc97879: Safely translate two-sided LIKE and ILIKE predicates into Foundry contains queries while preserving downstream exact filtering.

## 0.8.0

### Minor Changes

- 515f8dc: OSDK-free LiveOntology Gateway MVP: collection readiness and race-safe cleanup, non-blocking action refresh, structured remote errors, policy-aware describe projection, precise invalidation, attachments, and public Foundry action metadata. No generic link traversal, object-query helpers, or OMS/prefill metadata.

### Patch Changes

- Updated dependencies [515f8dc]
    - @party-stack/ontology@0.9.0

## 0.7.0

### Minor Changes

- a973080: add attachment constraints + metadata selection

### Patch Changes

- Updated dependencies [a973080]
    - @party-stack/ontology@0.8.0

## 0.6.0

### Minor Changes

- fe9443e: Add required action type identifiers to runtime metadata while keeping portable action definitions provider-neutral.

    Map Foundry action type RIDs into runtime metadata and support filtering the ActionType collection by ID.

### Patch Changes

- Updated dependencies [fe9443e]
    - @party-stack/ontology@0.7.0

## 0.5.0

### Minor Changes

- 1842e6c: Add required object and property identifiers plus title property metadata to runtime object metadata, while keeping portable ontology definitions provider-neutral.

    Map Foundry object and property RIDs into runtime metadata so downstream TanStack queries can filter the shared ontology metadata snapshot by ID.

### Patch Changes

- Updated dependencies [1842e6c]
    - @party-stack/ontology@0.6.0

## 0.4.2

### Patch Changes

- Updated dependencies [5bdc4be]
    - @party-stack/ontology@0.5.0

## 0.4.1

### Patch Changes

- dd8e2ee: fix function union types + function-backed action pulls
- Updated dependencies [dd8e2ee]
    - @party-stack/foundry-object-set-watcher@0.3.1

## 0.4.0

### Minor Changes

- 803610f: the big revamp

### Patch Changes

- Updated dependencies [803610f]
    - @party-stack/ontology@0.4.0

## 0.3.2

### Patch Changes

- 4d77e01: support edits history being unavailable with fallback

## 0.3.1

### Patch Changes

- ba0a1b9: fix pagination bug

## 0.3.0

### Minor Changes

- 2ee9520: introduce attachments

### Patch Changes

- Updated dependencies [2ee9520]
    - @party-stack/foundry-object-set-watcher@0.3.0
    - @party-stack/ontology@0.3.0

## 0.2.0

### Minor Changes

- 61724f7: actions

### Patch Changes

- Updated dependencies [61724f7]
    - @party-stack/ontology@0.2.0

## 0.1.1

### Patch Changes

- @party-stack/ontology@0.1.1

## 0.1.0

### Minor Changes

- 020b42a: initial release

### Patch Changes

- Updated dependencies [020b42a]
    - @party-stack/ontology@0.1.0
