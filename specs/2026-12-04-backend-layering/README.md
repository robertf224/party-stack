# Backends, stores and change feeds: future layering

Section 5 describes the current replica binding. See [Owned store adapters](./owned-store.md)
for the implemented storage hooks, [SQL layouts](../../packages/sql-ontology-storage/COLUMNS.md)
for physical planning and [online deployments](../../packages/ontology-storage/MIGRATIONS.md)
for the provider contract. The database sketches in sections 1–4 and the rollout below
are design history. In the implementation, a Runtime supplies Tables, `store` supplies
optional accelerators, and one ordered change source covers an owned namespace.
For the proposed adapter surface and rollout, see [Target adapter API](#target-adapter-api).
The design extends
[ontology composition future work](../2026-10-19-effect-tables-replica/ontology-composition-future-work.md),
which already asks for per-type capabilities and independently resumable change feeds.

## Summary

- **One backend contract.** Every authority implements it: Foundry, Salesforce, and our own
  owned backend over any database. It reports capabilities per object type.
- **One owned backend module.** It is composed over a **store**. A store must provide
  transactions over native columns. It may also provide native capabilities: SQL pushdown, a
  change feed, retention and bulk append. The owned backend uses a native capability when the
  store has one, and its own built-in implementation when it doesn't.
- **One way to use each database.** DuckDB is a store, like SQLite, Postgres and IndexedDB.
  Whether it is local or DuckLake, read-only or written through actions, it is configuration of
  the same store.
- **Change feeds are one abstraction.** It covers the owned journal, Postgres logical
  replication, DuckLake snapshots and provider feeds. Server delivery to replicas consumes any
  feed, not only the owned journal.
- **The parent-replica protocol is the backend contract plus a speculative extension.** A
  parent is a backend for committed state, and it also carries predictions and outbox handoff.

```
apps ── OntologyReplica ── replica (store: IndexedDB / SQLite / OPFS)
                           │  committed batches ◄── any change feed
                           │  speculative frames ◄── parent replica only
                           ▼
                     ontology-server (transports, authorization, delivery)
                           │
                     backend contract ── per-type capabilities
                      │                         │
           provider adapters              owned backend
           Foundry, Salesforce     mutators · receipts · capture · retention
                                                │
                                              store
                     IndexedDB · SQLite · Durable Object · Postgres · DuckDB/DuckLake
                                                │
                                    shared SQL compiler (SQL stores)
```

## 1. The backend contract

This earlier proposal illustrates the storage requirements. The [target adapter API](#target-adapter-api)
supersedes its feed list and action signatures. The earlier design keeps the same reads and
`applyAction`. Its single `changes` hook becomes a list of feeds, and global capability flags
become per-type capabilities.

```ts
interface OntologyBackend {
    readonly sourceId: string;
    readonly describe: Effect<BackendDescription, BackendError>;

    // reads
    readonly loadSubset: (subset: ObjectSubset) => Effect<BackendSnapshot, BackendError>;
    readonly aggregateSubset?: (subset: AggregateSubset) => Effect<AggregateSnapshot, BackendError>;
    readonly query: (document: QueryDocument, options?: QueryOptions) => Effect<Record<string, unknown>, BackendError>;
    readonly executeFunction?: (name: string, parameters: Record<string, unknown>) => Effect<unknown, BackendError>;

    // writes
    readonly applyAction?: (request: ActionRequest) => Effect<ActionReceipt, BackendError>;

    // freshness
    readonly feeds: readonly ChangeFeed[];
    readonly watchSubset?: (subset: ObjectSubset) => Effect<Stream<SubsetWatchEvent>, BackendError, Scope> | undefined;
}

interface BackendDescription {
    readonly types: Record<string, TypeCapabilities>;
}
interface TypeCapabilities {
    readonly reads: { readonly aggregate: boolean; readonly pushdown: "subset" | "plan" };
    readonly writes: boolean;
    /** How a replica keeps this type fresh. */
    readonly freshness:
        | { readonly kind: "feed"; readonly feed: string } // durable, resumable changes
        | { readonly kind: "invalidate" } // watchSubset hints; reload on change
        | { readonly kind: "refresh"; readonly maxAgeMs: number } // poll
        | { readonly kind: "none" }; // one-shot reads only (analytical types)
}

/** One resumable source of committed changes. A backend may have several. */
interface ChangeFeed {
    readonly id: string;
    readonly objectTypes: readonly string[];
    readonly pull: (from: FeedPosition | undefined, limit?: number) => Effect<FeedPage, BackendError>;
    /** Wake-up hints; pull recovers after reconnect. */
    readonly watch?: Effect<Stream<void, BackendError>, BackendError, Scope>;
}
interface FeedPage {
    readonly batches: readonly ChangeBatch[]; // today's BackendCommit
    readonly position: FeedPosition;
    readonly hasMore: boolean;
    /** The position is behind retained history: take a snapshot. */
    readonly expired?: true;
}
interface ChangeBatch {
    readonly position: FeedPosition;
    readonly changes: readonly ObjectChange[];
    /** Correlates the batch with an action receipt. */
    readonly operationId?: string;
}
```

A replica persists one position per feed instead of one journal head. Positions for different
feeds are not ordered relative to each other.

Today there is no `describe` hook on the backend. The server's `Describe` RPC builds an
`OntologyDescription` with global booleans (`changes`, `watchSubset`, `queries`, …) from which
optional hooks the backend implements. Global booleans can't say that one type has a feed and
another doesn't, so the target adds `describe` to the backend:

- It is an `Effect`, because an adapter may need to read metadata first. Foundry, for example,
  needs each object type's datasource to know whether its edits history is complete.
- It reports only what the hooks can't show: per-type freshness and the feeds. Whether the
  backend can execute or watch a query comes from `supports`.
- The server's `Describe` RPC forwards it to clients, minus any types the caller's policy hides.

## 2. The store

A store is what a database provides. It is today's `OntologyStorage`
(`ontology-storage/src/ontology/storage.ts`), grown in three ways. Today's stack has three
layers:

- `Driver`: physical rows (`table`, `key`, `data` as encoded JSON, index projections) and
  index entries.
- `Tables`: typed tables, indexes, transactions, and subset queries. The driver answers a query
  natively (SQL), or the shared planner does (memory, IndexedDB).
- `OntologyStorage`: object types over `Tables`. It provides `get`, `query` (a whole document,
  or one object type), `queryGrouped`, `put`, `delete`, `ensureIndex`, and transactions. The
  owned backend writes through it, and adds receipts, the journal and delivery on top.

The store is `OntologyStorage` with:

1. **Native columns.** One physical table per object type, derived from the IR. Only for
   object rows; bookkeeping tables (journal, receipts, outbox, coverage) can stay generic.
2. **Aggregates** as a read every store answers.
3. **Optional native capabilities** the owned backend can use.

SQL is not part of the interface. Reads go down as logical queries (subset, aggregate, and
later plans with joins). Each driver answers them natively or through the shared planner and
executor. SQL drivers (SQLite, Postgres, DuckDB) use the shared SQL compiler; memory and
IndexedDB use the existing planner. A future non-SQL driver answers them its own way.

```ts
interface OntologyStore {
    readonly name: string;
    /** Transactions over object types with native columns. */
    readonly transaction: <A, E, R>(body: (tx: StoreTransaction) => Effect<A, E, R>) => Effect<A, E | StoreError, R>;
    readonly read: <A, E, R>(body: (tx: StoreReadTransaction) => Effect<A, E, R>) => Effect<A, E | StoreError, R>;
    readonly migrate: (ir: OntologyIR) => Effect<void, StoreError>;
    // tx: get, put, patch, delete, query(subset | document), aggregate(AggregateQuery)

    // Optional native capabilities. The owned backend fills in any that are missing.
    /** A change feed the database produces itself. Otherwise, the owned journal. */
    readonly capture?: NativeCapture;
    /** Drop rows older than a bound cheaply (partition drop, snapshot expiry). Otherwise, a sweep. */
    readonly expire?: (objectType: string, olderThan: Date) => Effect<void, StoreError>;
    /** A bulk path for append-heavy types (COPY, the DuckDB appender, Parquet). */
    readonly append?: (tx: StoreTransaction, objectType: string, rows: readonly Row[]) => Effect<void, StoreError>;
}

interface NativeCapture {
    readonly covers: (objectType: string) => boolean;
    /** Tag the current transaction with an action's operation ID, so its batch carries it. */
    readonly tag: (tx: StoreTransaction, operationId: string) => Effect<void, StoreError>;
    readonly feed: (decode: (row: NativeChange) => ObjectChange) => ChangeFeed;
}
```

The shared SQL compiler sits below the store, inside the SQL drivers:

```ts
interface SqlDialect {
    readonly name: "sqlite" | "pg" | "duckdb";
    readonly placeholder: (index: number) => string; // ? or $1
    readonly timeBucket: (expression: string, bucket: TimeBucket) => string;
    readonly percentile?: (expression: string, fraction: number) => string; // absent: not supported
    readonly filterClause: boolean;
    // identifier quoting, null ordering, collation, …
}
/** Where a property lives: a native column, a JSON path (today's layout), or a Parquet column. */
type ColumnResolver = (objectType: string, path: readonly string[]) => string;
```

The replica's local storage uses the same store interface, through its core only for now.
Local SQL pushdown for live queries comes with our own query engine.

## 3. The owned backend

It's still one module, now parameterized by the store and by per-type policy.

```ts
makeOwnedBackend({
    ir,
    store,
    mutators,
    functions,
    receipts: { retention: days(7) },
    types: {
        "*": { capture: "auto", history: days(7) },
        // overrides per object type
    },
});

interface TypePolicy {
    /**
     * auto: the store's native capture if it covers the type, else the journal.
     * journal: the built-in journal, written in the action's transaction.
     * native: require the store's capture; fail at startup if absent.
     * none: no feed; the type is read one-shot (freshness "none" or "refresh").
     */
    readonly capture?: "auto" | "journal" | "native" | "none";
    /** Retained journal history for the type. */
    readonly history?: Duration;
    /** Row lifetime by a timestamp property, for append-only types. */
    readonly rows?: { readonly by: string; readonly retain: Duration };
}
```

How the owned backend chooses, per operation:

| Operation         | With the native capability                                       | Without it (built in)                              |
| ----------------- | ---------------------------------------------------------------- | -------------------------------------------------- |
| `loadSubset`      | `tx.query`: SQL drivers compile it                               | `tx.query`: the shared planner over indexes        |
| `aggregateSubset` | `tx.aggregate`: SQL drivers compile `GROUP BY`                   | `tx.aggregate`: the shared executor over a scan    |
| `query`           | Whole-document compilation where a driver supports it            | Shared executor over `tx.query` and `tx.aggregate` |
| `applyAction`     | Mutators in `store.transaction`; receipt in the same transaction | Same                                               |
| Change feed       | `store.capture.feed(...)`                                        | Journal rows written in the action's transaction   |
| Row retention     | `store.expire(type, before)`                                     | Bounded sweep by `rows.by`                         |
| Bulk writes       | `store.append` from mutators that write many rows                | Row-at-a-time `put`                                |

### Receipts

Receipts do three jobs:

1. **Deduplicate retries.** A retried action with the same operation ID returns its stored
   receipt instead of running again.
2. **Return results.**
3. **Correlate** an action with the change batch it produced, so a replica can confirm its
   prediction.

Native transaction identities only cover correlation:

| System                 | Native identity                          | Can carry our operation ID                                |
| ---------------------- | ---------------------------------------- | --------------------------------------------------------- |
| Postgres               | `xid` and commit LSN in logical decoding | `pg_logical_emit_message(true, …)` inside the transaction |
| MySQL                  | GTID in the binlog                       | Only through a row we write                               |
| SQL Server             | CDC start LSN, transaction ID            | Only through a row we write                               |
| SQLite, Durable Object | None                                     | Our journal                                               |
| DuckLake               | Snapshot ID                              | Snapshot commit metadata (to verify)                      |

A retry runs in a new transaction with a new `xid`, so no database deduplicates our actions for
us. The receipts table therefore stays ours, written in the action's transaction. Correlation
can be native: on Postgres, `NativeCapture.tag` emits a transactional logical-decoding message
carrying the operation ID, which arrives in the same batch as the rows.

### Delivery

The owned backend serves retained query results from its journal and tables.
A replica can also serve them from its visible state. A provider such as Foundry
can sit behind that replica. The replica owns demand, retention and handoff.
An adapter can supply a native live query without retaining a single object
for a child. See [the current interface](#querying-changes-and-system-state).

The target moves the delivery manager into ontology-server, as a component over any backend
that offers:

- **a feed** for the selected types;
- **snapshots consistent with a feed position**. `backend.query(subset)` returns the position its rows
  are consistent with. `BackendSnapshot.cursor` is already that field for the single journal;
  with several feeds it becomes a position per feed. Owned stores read the journal head in the same transaction. Postgres
  reads in a snapshot and records the LSN. DuckLake reads at a snapshot ID.

Then an owned backend over Postgres with logical replication, or over DuckLake, serves
selected delivery without the owned journal. A backend without consistent snapshots, such as
Foundry, keeps the replica role. Delivery bookkeeping (streams, positions, acknowledgements)
lives in the server's own store.

## 4. Wiring each database

### IndexedDB: we implement everything

```ts
const store = indexedDbStore({ database: "notes" }); // transactions only
const backend = makeOwnedBackend({ ir, store, mutators });
// executor reads, journal feed, sweeps: all built in
```

### SQLite and Durable Object SQLite: SQL reads, our journal

```ts
const store = durableObjectStore(ctx.storage); // sql: sqlite dialect; no native capture
const backend = makeOwnedBackend({ ir, store, mutators }); // shared runtime alarm runs sweeps
```

### Postgres: SQL reads, logical replication as the feed

```ts
const store = postgresStore({
    sql: pool,
    capture: logicalReplication({ slot: "party_stack", publication: "party_stack" }), // optional
});
const backend = makeOwnedBackend({ ir, store, mutators, types: { "*": { capture: "auto" } } });
// feed position = LSN; transaction boundaries preserved; no journal table
// without `capture` (no replication permission), the same wiring falls back to the journal
```

Costs: `wal_level=logical`, a replication slot per backend, and monitoring so an abandoned slot
doesn't hold WAL indefinitely.

### DuckDB and DuckLake: one store, local file or lake

```ts
const store = duckDbStore({
    connection: ducklake({ catalog: quackCatalog(catalogUrl), data: "r2://telemetry/" }),
    // or: duckDbFile("/data/app.duckdb"), or an in-memory connection for tests
    capture: ducklakeSnapshots(), // optional: snapshot ID as position, snapshot diffs as batches
    execute: queryService(url, token), // or ducklings in a Worker, or @duckdb/node-api in Node
});
```

A telemetry ontology that writes and reads entirely through party-stack:

```ts
const backend = makeOwnedBackend({
    ir: telemetryIr, // Span, LogRecord, MetricPoint; action recordSignals
    store,
    mutators: {
        recordSignals: (tx, { parameters }) => mergeSignals(tx, parameters.batch), // merge rules, bulk append
    },
    types: {
        Span: { capture: "none", rows: { by: "startTime", retain: days(90) } },
        LogRecord: { capture: "none", rows: { by: "timestamp", retain: days(90) } },
        MetricPoint: { capture: "none", rows: { by: "intervalStart", retain: days(90) } },
    },
});
// served by ontology-server; writers submit recordSignals through an outbox (receipts dedupe retries);
// viewers call LiveOntology.query; aggregates compile to DuckDB SQL; retention expires snapshots or files
```

Reading tables that something else writes is the same store, with tables mapped to external
relations and no mutators:

```ts
const store = duckDbStore({
    execute: queryService(url, token),
    tables: { Span: parquetFiles(listSpanFiles), LogRecord: parquetFiles(listLogFiles) },
});
const backend = makeOwnedBackend({ ir, store, mutators: {}, types: { "*": { capture: "none" } } });
```

### Foundry and Salesforce: provider adapters

These implement the backend contract directly: their APIs are the authority. Foundry reports
`aggregate: true` and `pushdown: "subset"` per type, plus `freshness: "invalidate"` where the
object-set watcher covers the type, and `refresh` elsewhere.

### What each database fills in

| Slot          | IndexedDB | SQLite / Durable Object | Postgres                        | DuckDB / DuckLake           |
| ------------- | --------- | ----------------------- | ------------------------------- | --------------------------- |
| Transactions  | native    | native                  | native                          | native                      |
| Read pushdown | executor  | SQL (sqlite)            | SQL (pg)                        | SQL (duckdb)                |
| Change feed   | journal   | journal                 | logical replication, or journal | snapshots, journal, or none |
| Row retention | sweep     | sweep                   | partition drop, or sweep        | snapshot or file expiry     |
| Bulk append   | none      | none                    | `COPY`                          | appender / Parquet          |

DuckLake details to verify before relying on them: the snapshot change-feed function, small-write
inlining, `MERGE INTO`, and catalog access from a Worker (quacklake, or a custom ducklings build).

## 5. Parent replicas and the backend contract

The speculative extension is what a parent replica sends a child beyond committed rows. Each
`ClientState` carries a `ReplicaStateSnapshot`:

- `base`: committed rows;
- `overrides`: the parent's predicted values for rows, from its pending actions;
- `pending` and `completed`: action records.

Around it are:

- **Sessions:** `openClient` leases a session, and a resume token survives reconnects.
- **Views** carry the child's multi-root query and a generation number. The replica adds a
  private query root for the action outcomes it needs. `updateView` changes the selection in place.
- **Submission** via `submit` confirms durable parent acceptance. The child marks the action
  acknowledged and stops submitting it. Until the parent's prediction arrives the child
  keeps applying its own. Installing the parent override and matching action together
  sets `includedInBase`. The child then uses only the inherited prediction. A lost
  connection after acceptance requires state repair and never requeues the submission.
- **Acknowledgements:** let the parent collect delivery state.

For example, a browser tab is a child of a SharedWorker replica, which is a child of a Foundry
backend. The tab sees the worker's predictions immediately, and its actions go through the
worker's outbox.

Pass one backend to the replica, whether the peer is local, HTTP or a worker.

```ts
const replica = yield* makeReplica({
    definition: { kind: "static", ir },
    backend: client.backend,
});
```

- **Committed reads** use the backend's finite operations. A direct replica synchronizes
  through snapshots, watches or the change journal.
- **Parent sessions** are optional. When `backend.speculative` exists, the child synchronizes
  through that session and hands off pending actions to the parent. It never submits the
  same action directly as well. A parent acknowledgement can precede upstream commitment.
- **Identity** comes from the binding. A factory following a changing definition returns a
  replacement backend as a unit. The transport describes the negotiated methods, including
  `speculative` when sessions are available. Older persisted descriptions normalize on open.
- **Serving** a replica can publish both paths. A private worker port that only serves sessions
  passes `replica`, `enableRealtime: true`, `dangerouslyAllowInternalAccess: true` and `authorize`
  to `serveOntologyWorker`. Neither a proxy nor a policy projection forwards raw
  parent state. Permission to see a row does not grant permission to inspect a pending invocation.

See [the session operations](../../packages/ontology-backend/src/protocol.ts) and
[server composition](../../packages/ontology-server/src/composition.ts).

### Current adapter surface

The shared planner works in terms of logical operations. It knows that dropping a predicate
requires applying the limit later. A provider knows whether its index can answer that predicate
and what a native comparison means for a given property. Keep value-dependent translation
inside the provider. For example, a case-sensitive lexical range can cover a literal prefix
when the provider's ordering agrees with the engine. A wildcard evaluated against individual
lowercased tokens can provide candidates even though the IR has no operator for that tokenizer.
Recheck those candidates using the original expression before counting or limiting matches.

The [backend contract](../../packages/ontology-backend/src/index.ts) has one finite
operation. `backend.execute(document, { inputs })` returns `{ data, coverage? }`.
`readObjects(backend, objectSubset("Issue"))` uses that operation with `coverage: true`
for complete objects, ordered keys and any coordinated cursor. Projected columns never prove
offline coverage. `backend.watch(document)` registers invalidations.
`backend.liveQuery(document)` provides maintained results when the provider can
compute them directly. It can handle a different set of documents from either finite
execution or invalidation.

A provider with a native [query planner](../../packages/ontology-backend/src/query.ts)
can accept a whole document or just some of its roots.

```ts
const backend = makeOntologyBackend({
    ir, name, sourceId,
    supports: document => ({
        execute: canExecute(document) ? "exact" : "unsupported",
        watch: canWatch(document) ? "exact" : "unsupported",
    }),
    execute: (document, settings) => runNative(document, settings?.inputs),
    watch: document => registerNative(document),
    liveQuery: (document, settings) => maintainNative(document, settings),
    action: name => bindings.get(name),
    executeFunction,
})
```

- The executor validates inputs and the document before offering it for native execution.
  If declined, it recursively splits independent roots and lowers remaining work through the
  storage evaluator. Correlated reads stay attached until the parent bindings are available.
  Policy and entity-grant evaluation keep their trusted reader.
- Support decisions are uncached by default. Use `structuralQueryKey` only when replacing
  a literal with another of the same primitive type preserves support. The cache holds
  up to 256 decisions per adapter instance. It never stores executable statements or results.
  Building the key walks the whole fragment. For Foundry and Salesforce the support check
  itself is cheaper, so both skip the cache. For example, `ILIKE 'abc%'` and `ILIKE '%abc'`
  produce the same structural key. A provider that can only execute the first pattern must
  inspect the value on each call or choose a key that distinguishes them. Value-dependent
  translations such as the choice of a prefix bound run on each request.
- Providers implement `execute` for documents they can handle. A keyed object reader
  can use `objectExecutor` to implement the object projections needed by the evaluator.
  An aggregate implementation can use `aggregateRead` and `aggregateResult`.
  Selected columns include keys and inputs for local rechecks. The planner can drop projection,
  ordering and the window, then the filter. It reapplies residual operations before limiting.
  Remote grouping requires native support to avoid unbounded downloads.
- Watching can choose a different fragment. For a grouped or related query, a combined
  watch can invalidate from each referenced local object type. If one dependency cannot be
  covered, the combined watch is unavailable. Invalidation hints can arrive independently.
  A transactional subscription uses selection delivery instead.
- `action(name)` binds apply, validation, parameter resolution and retry safety for each declared
  action. The same bindings drive dispatch and RPC discovery. Older clients see a conservative
  global guarantee. Session acceptance and provider retry safety are independent.
- `changes.objectTypes` limits the current single journal to specific types. Omission preserves
  the whole-binding contract. A covered snapshot must have a coordinated position. Uncovered
  types keep their watches and age checks. Changing a stored feed scope requires a fresh namespace.
- Acquire `const check = yield* makeQueryCheck({ intervalMs, version })` once per authorized
  dataset. Return it from `check(document)` for queries the token covers. The planner samples
  before reading and shares observations across active queries. A changed, unknown or expired
  version requests a full read. Denials end the observation. The token grants no coverage and
  advances no replay position. RPC clients receive invalidations through Watch.

### Choosing a relationship plan

Offer the complete query to the provider first. When it declines, the
[relationship planner](../../packages/ontology-storage/src/query/relationships.ts)
can read an ordered issue window and check the projects it references, or
find matching projects first and fetch issues by those keys. This works for
positive `exists` through declared links in both directions. More general
correlations use the evaluator.

- A bound primary key or a small set of keys can determine the first lookup.
  The optional `flip` hint forces a direction on eligible links.
- An adapter can return a cheap local `estimateRows(document)` or advertise
  already known `indexes(type)`. Equality and membership on ordinary unique
  fields suggest a small lookup. The provider never enumerates join plans.
- The backend remembers up to 256 counts from exhausted first pages by filter
  shape. It keeps no rows or literal values. A full page can invalidate a
  previous small count. This history is advisory even for the same literals.
- A small estimate can save a speculative request. Otherwise the planner
  probes both sides of a bounded window. It measures actual matches on the
  ordered page and can change direction or size later pages by match density.
  Every result still comes from verified reads. Live queries and pins retain
  the actual dependencies, including probes, so changes can trigger replanning.

### Candidate scans

`supports` can report `execute: "inexact"` for a physical scan that returns a
superset. Only exact fragments qualify for native projected execution. A
candidate scan loses the window unless the adapter declares
`candidatePaging: "cursor"` and reads candidates in the requested order.
It must return `scannedThrough` until exhaustion. The backend asks for a
prefix including the offset and rejects stalled cursors and incomplete
continuations.

For example, an inexact token-prefix lookup for `title ILIKE 'abc%'` can return
`'other abc'`. Retain the original predicate and the title column. Apply it before
counting or limiting rows. A page of 50 candidates may produce only 30 results, so
keep fetching until 50 match or the source is exhausted. A candidate path must
include every true match. An estimate can change the choice of plan and can never
justify skipping this check.

See the [original relationship planner](https://github.com/robertf224/party-stack/pull/343),
[DataFusion filter and limit pushdown](https://docs.rs/datafusion/latest/datafusion/catalog/trait.TableProvider.html)
and [SQLite virtual table costing](https://www.sqlite.org/vtab.html#the_xbestindex_method).

### Querying changes and system state

The system resource presents the local and inherited outbox as `PendingAction` rows. It copies
only the invocation ID, action type, state, attempt count and two flags. The edit, remove and
retry actions call the owner directly so a blocked outbox cannot block its own controls.
Remote calls still require the existing control permission in addition to system access.
A subscription that reads `PendingAction`, even in a nested selection, retains
interest in the parent queue until release. Pin and Replica queries leave that
interest alone. The local outbox editor uses `replica.outbox.liveQuery` to
inspect arguments, failures and replay information. An argument can change
without changing any public summary column. A client cannot use the public
system resource to fetch these details.

One `LiveQuery` RPC carries both kinds of maintained query.

- **Results.** The adapter can return a stream of `LiveQueryBatch` updates
  for a whole document. If it declines before acquisition, the serving planner
  can register watches, checks or polling, then evaluate the query on each
  invalidation. An accepted stream starts with a reset. A batch can replace
  a root or carry ordered row edits. A multi-root batch advances as a unit.
  The planner reports a disconnected stream as retryable even if it ended
  before the first answer. A consumer may unsubscribe at any time.
- **Retained objects.** The replica calls `backend.liveQuery(document, { delivery })`
  with a resume position and optionally a client lease. The scoped
  `DeliverySubscription` supplies frames and acknowledgments. Each bound root
  must select a whole row. The receiver installs the union keyed by type and
  primary key. A title or count cannot populate this cache. The two
  `liveQuery.acknowledge` channels distinguish committed positions from
  speculative session positions when an acknowledgement arrives after reconnect.

`replica.liveQuery` yields deltas. `ontology.liveQuery` materializes results for
listeners. `readFrom` chooses the data source. `waitFor` sets the minimum evidence
for the first answer. An observer waiting for a complete window receives one
baseline including all earlier changes. A later loss of coverage is visible
on the next update. A live result has no replay guarantee.

Application code supplies one query. The replica derives the rest.

```ts
const issues = query.from({ issue: "Issue" }).where(({ issue }) => eq(issue.status, "open"))
const handle = ontology.liveQuery(issues)
const stop = handle.subscribe({ onData: showIssues, onError: reportError })
```

The [replica](../../packages/ontology-replica/src/engine.ts) combines dependencies
from active observers, offline pins and pending writes. Closing this observer
can release its demand without dropping objects another consumer still needs.

- `objectSubset` describes a region of one type, including its predicate,
  order and window. It answers whether a local cache can serve a new read.
  Knowing the first ten open issues cannot establish that the eleventh is absent.
- `objectDocument` encodes those regions as named whole-row roots in ordinary
  query IR. One delivery can then update every root at one position, installing
  each object only once. A private parent can include a system root in the same view.
- The replica increments and persists `generation` when the combined selection
  changes. On a switch from open to assigned issues, a late response for open
  issues cannot satisfy the replacement. The stream position identifies the data.
- The replica derives a private `system.Action` ID predicate from pending and accepted writes and explicit
  local interest. An item leaving a pending query says nothing about whether
  it committed or failed. The parent must include the corresponding outcome
  without sending every other client's completed action history.

Both snapshot and incremental servers with native delivery use the same subscription
for initial state, changes, replacement, acknowledgments and release. Snapshot mode
replaces the selected state every time and restarts with a fresh baseline on reconnect.
Incremental mode sends patches after the baseline and can resume a retained stream.
A live speculative parent must offer selected delivery. The subscription owns the leases
for its selected roots. Closing it releases them even on transport interruption. A parent
can immediately send resident rows with incomplete coverage, then report completed coverage
as soon as its own upstream confirms those rows.
A one-shot child requests `Read` with replica consistency. The parent validates the session,
holds and synchronizes the selected rows, then captures state and coverage together before
releasing its interest. This requires no separate per-subset demand stream.

A session-only port returns `NotImplemented` for direct queries. A replica can still
run finite pull-through queries over that session. Discovery
describes optional methods that change the client's strategy before the first read.

- `delivery` lets a client retain committed entities. `speculative.delivery` also carries predictions.
- `changes.mode` distinguishes `journal` (ordered commits within retention) from
  `projection` (coalesced catch-up to authorized rows). Both use `changes.pull`.
  `changes.watch` wakes the puller. A projection cursor cannot prove an action's outcome.
- `speculative` selects the parent session protocol for predictions and write handoff.
- `watch` registers a document for invalidations while the client obtains the rows separately.

The RPC description's `watch` flag gates the Watch endpoint. The serving
backend plans the requested document against its own capabilities before
opening streams. It may choose object dependencies for a grouped result.
There is one RPC registration for this plan. Registration failures propagate
to the observer without trying a less specific request.

The owner evaluates the system predicate over safe columns in the same transaction as
the visible domain selection. A single sequence may span many frames. Installation waits
for the final frame. The public system resource exposes summaries. The trusted session still
transfers full pending records for handoff and follows selected action IDs through settlement.
These IDs remain selected even if a row leaves the inspection query. Pins and detailed
diagnostics live outside that transaction.

Use `queryChanges(feed, document, { cursor, live: true })` for catch-up and observation.
It registers the feed before reading. Without `live`, it finishes at the current head.
For a page already in hand use `queryChangePage(page, document)`.
[The executable example](../../packages/ontology-backend/src/ownedJournal.oracle.test.ts)
correlates `Commit` with `ObjectChange` and preserves commits with no row edits. The view has
no row payloads, no second write path and no separate retention. Ordinals order one page.
Always advance using the page cursor after successful processing, even if the query selected
nothing. An opaque cursor cannot be ordered by a comparison in a query. A filtered result
does not give the caller permission to read the underlying feed.

### Committed changes and replication

The replica has one transactional writer for committed puts and removals from journal pages,
exact watch events and selected delivery. Both owned and parent delivery use the same receiver.
The writer batches independent keys and flushes at ordering boundaries. The caller advances its
own position in the same transaction as the installed rows. Full snapshot reconciliation still
compares previous rows and repairs coverage. A watch exit triggers a read by key.

The progress each input can establish differs.

| Input             | What the position identifies                                          | What a removal means                                                       |
| ----------------- | --------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Journal           | A prefix of retained commits in one feed                              | The object was deleted                                                     |
| Selected delivery | A version of a client's selected state, including its coverage        | The key left the selection. Retain unrelated cache entries on view changes |
| Exact watch       | Only the current subscription, unless the source also supports replay | A delete is conclusive. An exit alone requires repair                      |

For example, a task can move from open to closed and back between two published views.
A selected patch can legitimately contain no changes. An automation that must observe every
closure needs retained commit history or explicit events. A client maintaining the current open
tasks can use either input if it has a valid baseline. Never treat a delivery sequence as a feed
cursor. Parent predictions, session leases, acknowledgements and pending-action handoff are
additional client state and remain private to that session.

The next step for replication is to derive selected delivery from any eligible feed plus a
consistent snapshot, as described in [Delivery](#delivery). Keep the producer usable by a
headless replica. A server can expose the resulting subscription over a transport.

## 6. How the aggregation work lines up

| v0 piece                            | Place in this layering                                             |
| ----------------------------------- | ------------------------------------------------------------------ |
| Query grammar, reference evaluator  | Definition and query engine                                        |
| `aggregateSubset`                   | A read in the backend contract (`reads.aggregate`)                 |
| Shared SQL compiler, DuckDB dialect | The compiler inside SQL drivers                                    |
| `duckdb-ontology`                   | The DuckDB store's read half: dialect, relation mapping, `execute` |

The store interface doesn't exist yet, so v0 ships a temporary read-only factory in
`duckdb-ontology` over those same pieces. When the store and the owned backend's per-type
policy land, the factory becomes `makeOwnedBackend({ store: duckDbStore(…) })`. Callers change
one line, and the compiler, dialect and relation mapping carry over unchanged.

## 7. One read surface: `execute` and `watch`

Today a backend has one read method per shape of work it accepts:

- `loadSubset`: one type, a filter, an order and a window, with every property;
- `aggregateSubset`: the same filter, grouped and aggregated;
- `query`: a whole document;
- `watchSubset`: changes to one subset.

The target replaces them with two methods that take query IR. Subsets stop being an input
shape and become what an entity read reports it covered.

```ts
interface OntologyBackend {
    /** A fragment is a Query: one type's rows, a join, a link traversal, a group, a whole document. */
    readonly execute: (fragment: Query, options: ExecuteOptions) => Effect<ExecuteResult, BackendError>;
    /** Entity reads: changes to what the read covered. Result reads: invalidations. */
    readonly watch?: (fragment: Query, options: ExecuteOptions) => Effect<Stream<WatchEvent>, BackendError, Scope> | undefined;
    /** Pure and synchronous, so the planner can try alternatives cheaply. */
    readonly supports: (fragment: Query) => Support;
}
interface Support {
    readonly execute: "exact" | { readonly residual: Expression } | "unsupported";
    /** How the backend can keep this fragment's result fresh. Only asked of what it executes. */
    readonly watch: "objects" | "invalidations" | "none";
}
interface ExecuteOptions {
    /** `entity`: whole rows with identity and versions, for the store. `result`: the selected values. */
    readonly mode: "entity" | "result";
    readonly inputs?: Inputs;
}
interface ExecuteResult {
    readonly rows: unknown;
    /** Entity mode: the subsets these rows are complete for, and as of which position. */
    readonly covered?: readonly { readonly subset: ObjectSubset; readonly position?: FeedPosition }[];
}
```

### Coverage comes out of a read, not into it

Sync needs subsets because of coverage. The replica can only say "every row of `Task` matching
this filter, in this window, is here as of this position" about a subset. The demand cache,
pins, retention and offline reads rely on that statement.

Today the subset is also the request, so a query that reads several types becomes a waterfall.
A pin over projects and their issues loads the projects, then the issues of those projects.
In the target, the replica sends the whole query in entity mode, and the backend returns every
row it read together with the subsets those rows complete:

- `Project where owner = me`;
- `Issue where projectId in (the returned ids)`.

`loadSubset` is the case where the fragment is already one subset, and `covered` repeats it.

Not every read yields a useful subset:

- **Grouped or projected results** can't be merged into the store row by row, so a result-mode
  read covers nothing.
- **Windows per parent** (each project's 5 newest issues) cover one window per parent. The
  replica can record them as one partitioned window, or not cover them.
- **Positions.** A backend with snapshots returns one position for the whole read. Without them
  (Foundry), each subset is covered as of the time it was read, and freshness comes from polling.

Every backend must accept single-subset fragments in entity mode. That is the baseline
capability. Everything larger is negotiated.

### One `supports`, two answers

Executing and watching are separate abilities. DuckDB runs any query and watches none.
Foundry runs a grouped query, but can only subscribe to an object set. So one `supports` call
answers both for a fragment, and the planner reads whichever it needs:

- `watch: "objects"`: the objects that entered, changed or left the fragment, as
  `watchSubset`'s `put`, `exit` and `delete` do today. For entity reads.
- `watch: "invalidations"`: only that the result may be out of date, like `watchSubset`'s
  `void` hint today. The replica reads the fragment again.
- `watch: "none"`: the planner falls back to polling the fragment, or to one-shot reads.

### Watches and feeds

Both can carry row changes. What separates them is scope and durability:

|               | Watch                                                                            | Feed                                          |
| ------------- | -------------------------------------------------------------------------------- | --------------------------------------------- |
| Covers        | One fragment, while the subscription is open                                     | Whole object types, for as long as it retains |
| Resumes       | No: after a reconnect it sends `reset`, and the replica reads the fragment again | Yes: from a position the replica persists     |
| Order         | Within the subscription                                                          | One order per feed, across its types          |
| Asked through | `supports(fragment).watch`, then `watch`                                         | `describe`, then `feeds[i].pull`              |

The backend description identifies each feed and its object types. The replica consumes a
feed with `pull(position)`
and `watch` wake-ups, and persists one position per feed.

Feeds take precedence over `watch`. For each object type a fragment reads, the planner checks:

1. **The replica consumes a feed for the type.** If a snapshot covers the fragment and the feed
   has kept it current,
   the fragment runs locally and is maintained incrementally. Neither `execute` nor `watch` is
   called. If a type's feed has expired, the replica takes a snapshot first.
2. **No feed, `watch` answers `objects`.** The replica runs the fragment in entity mode, records
   coverage, and applies the changes. This is today's demand sync with `watchSubset`.
3. **`watch` answers `invalidations`.** The replica runs the fragment in result mode, and again
   after each invalidation.
4. **`watch` answers `none`.** It polls at the type's `maxAgeMs`, or serves one-shot reads only.

A fragment over types with different answers splits at those types, and each part takes its own
row in this list.

### Filtered feeds

A feed is whole object types by default. Some sources can filter one: Postgres publications take
a row filter, and turn an update that moves a row out of the filter into a delete. A filtered
feed is a durable, resumable watch of one subset:

- `describe` would say which feeds accept a filter, and `pull` would take it.
- The replica then holds only that subset of the type, so its coverage is the subset, not the
  type. Queries outside it fall back to `watch` or one-shot reads.
- The source must report objects that leave the filter, as `exit`, or the replica keeps them.
  A source that can't (Foundry's edits history filters only by key, time and kind of edit) can't
  offer filtered feeds.

### Example: a feed from Foundry's edits history

Foundry keeps an edits history per object type (`getEditsHistory`, a preview endpoint). Each
entry has the object's primary key, the action's `operationId`, a timestamp, and a create,
modify or delete edit with property values. An earlier collection adapter read it with a
timestamp cursor; it was retired because nothing guaranteed the history was complete or
retained (see [ontology composition](../2026-10-19-effect-tables-replica/ontology-composition-future-work.md)).

For an edits-only object type (an `ObjectTypeEditsOnlyDatasource`, whose properties only actions
write), the history is every change, which is what a feed needs:

- **Eligibility.** The adapter reads each type's datasource from Foundry's metadata. Only
  edits-only types get a feed. A type backed by a dataset can change through a build, which
  leaves no edit, so it keeps its object-set watch.
- **One feed per type.** The endpoint is per type, so each feed carries one type, and positions
  across types are not ordered. Links stored as foreign keys arrive as property edits. The
  history leaves out other link edits, so a type linked through a join table can't use a feed.
- **Position.** The history has no sequence number, only timestamps. The position is the last
  timestamp plus the entries already applied at it, as the old cursor was. Each pull rereads a
  short window before the position and drops entries it has applied, in case entries become
  visible late.
- **Batches.** Entries are grouped by `operationId` into one `ChangeBatch` each. That id is the
  action's RID, so the batch correlates with the action's receipt.
- **Partial rows.** A modify edit carries only the changed properties. A feed consumer holds every
  row of the type, so `ObjectChange` gains a `patch` kind that is valid in feeds only.
- **Snapshots.** A new or expired consumer loads the type with `loadObjects`, then pulls from the
  time the load started. Replaying an edit the snapshot already contains is harmless, because
  edits apply in order and creates and deletes are idempotent.
- **Expiry.** If the history is unavailable or no longer reaches the position, `pull` reports
  `expired` and the replica takes a snapshot. How long Foundry retains history needs verifying.
- **Wake-ups.** The object-set subscription the adapter already opens becomes the feed's
  `watch`: a hint to pull.

### Strategies for a live query

The design goal is one maintained result for both a local observer and a downstream
replica. Start with a snapshot, then publish membership and value changes or request a reset.
The UI normally observes visible replica rows, including predictions. A committed observer
must ignore a prediction and its rollback. Delivery adds resumable positions, leases and
acknowledgements around that result. A live observer alone cannot establish replayable history.

The SDK exposes `ontology.liveQuery(query)`. Each handle shares one replica stream across
subscribers. It acquires resources on the first subscription and releases them on the last
unsubscribe. A listener reads `getSnapshot()` or receives `onData` and `onError` callbacks.
A headless consumer can use `replica.liveQuery(document)` directly as an Effect stream.
The replica chooses a strategy for the whole document.

1. **Sync and evaluate locally.** A projection or correlation holds the subsets
   its plan reads. Plans can update affected rows and correlated keys incrementally
   or recompute. The observer releases dependencies it no longer needs.
   `readFrom: "local"` works with resident rows only, including for groups.
2. **Execute remotely.** A grouped document defaults to a committed read.
   Any query with `readFrom: "committed"` requests a native result stream or a
   maintained query planned at the source. Source results have no entity coverage.

One-shot `ontology.query` defaults to a committed direct read without demand.
With `readFrom: "replica"` it consumes the first admissible live result and releases
demand. Cached data may already satisfy it. A group requires committed or local reads
until a replica can prove coverage of all the inputs to the group.

The native [React hooks](../../packages/ontology-react/README.md) consume these
views. [The optional TanStack DB adapter](../../packages/ontology-tanstack-db/README.md)
uses the same public query machinery. Its mirror needs keyed edits and revisions
to show that the local collection has applied all changes through a coverage proof.

### Negotiation

The shared planner asks `supports` about the complete document, then independent
roots, then physical reads. The provider may choose its own algorithm inside an
exact fragment. The shared planner chooses the order of reads across fragments.
For example, counting issues by status can use an exact native query, a grouped
scan, or local grouping over resident rows. A remote query with no aggregate
support fails explicitly so that a small count cannot silently download a table.

Capability decisions must be cheap and synchronous. Actual planning may also
read bounded probes. See [relationship planning](#choosing-a-relationship-plan)
and [candidate scans](#candidate-scans) for the rules.

### Target adapter API

This is an earlier proposal for whole-fragment negotiation and multiple feeds. See
[the current surface](#current-adapter-surface) for the implemented scan API. In particular,
`mode` below is a planning concern. Adapter authors receive a physical selection instead.

```ts
type Op<A> = Effect<A, BackendError>;
type Lease<A> = Effect<Stream<A, BackendError>, BackendError, Scope>;

interface BackendAdapter {
    name: string;                     // Diagnostics, never an identity key.
    sourceId: string;                 // Stable across reconnects to the same logical source.
    ir: OntologyIR;                   // The contract against which the adapter was built.
    networks?: readonly string[];     // [] for a local worker. Omitted defaults to the internet.

    // Pure and cheap. An aggregate may execute remotely but only its input rows may be watchable.
    supports(fragment: Query, mode: "entity" | "result"): Support;
    // Entity reads report exact coverage. Projected results fill no entity cache.
    execute(fragment: Query, options: ExecuteOptions): Op<ExecuteResult>;
    // Establish and buffer interest before the initial read. Closing the scope releases it.
    watch?(fragment: Query, options: ExecuteOptions): Lease<WatchEvent> | undefined;

    // Keyed by stable scope within this binding. Several types can share a dataset.
    changes?: Readonly<Record<string, ChangeSource>>;
    // Resolve once per declared action in the scoped factory. Omit for read-only adapters.
    action?(name: string): ActionBinding | undefined;
    executeFunction?: OntologyBackendService["executeFunction"]; // Provider functions.
    attachments?: BackendAttachments; // Staging, byte ranges and metadata.
    encrypted?: BackendEncryptedValues; // Authorized operations on encrypted handles.
    speculative?: SpeculativeReplication; // Private replica sessions and outbox handoff.
}

interface ActionBinding {
    // Whether retrying the same key and payload is safe across restarts within receipt retention.
    supportsIdempotency: boolean;
    // The name was bound once. Keep the invocation ID, inputs, replay data and uploads.
    apply(request: Omit<ActionRequest, "name">): Op<ActionReceipt>;
    // No provider validation means the caller cannot claim the provider accepted the inputs.
    validate?(parameters: Record<string, unknown>, options?: { knownParameters?: readonly string[] }): Op<ValidationReport>;
    // Read-only defaults and edit prefills.
    resolveParameters?(parameters: Record<string, unknown>): Op<Record<string, unknown>>;
}

type ChangeSource =
    | {
          kind: "check";
          objectTypes: readonly string[];
          check(previous?: Observation): Op<CheckResult>; // A cheap comparison per dataset.
      }
    | {
          kind: "feed";
          objectTypes: readonly string[];
          pull(position?: FeedPosition, limit?: number): Op<FeedPage>; // Replay retained changes.
          watch?: Lease<void>; // A hint to pull sooner. Correctness rests on pull.
      };

type Observation = string; // Opaque provider token.
type CheckResult =
    | { kind: "baseline" | "unchanged" | "changed"; observation: Observation }
    | { kind: "unknown" }; // Cannot compare. Keep the refresh fallback.
```

**Construction.** Acquire any required provider metadata in the scoped factory, then call
`makeOntologyBackend(adapter)`. It derives a serializable description of the allowed types,
change scopes, per-action guarantees and session support for the caller. Keep credentials and
functions local. Refresh this description when permissions or capabilities change independently
of the ontology contract. Transport still enforces access on every operation. The backend owner
schedules maintenance. Selected delivery and acknowledgements remain server optimizations.

**Examples.** A read-only adapter supplies identity, definition, `supports` and `execute`.
An owned backend can add a shared journal and keyed receipts. A provider can use a coarse
dataset check for imports and a second check for interactive edits affecting the same type.
A parent adds sessions to the binding it publishes to trusted children. A proxy exposes only
the committed path.

### Binding actions

The adapter exposes one pure lookup. Resolve each allowed action against the definition when
binding, and derive the advertised guarantees and dispatch table from that same result.
An absent binding means unsupported. Reject unknown names before dispatch. The RPC request and
stored outbox entry still carry the action name. Only the bound handler omits it.

```ts
// An application can assemble a small set of distinct implementations.
const implementations = new Map<string, ActionBinding>([
    ["CreateTask", { supportsIdempotency: false, apply: createTask, validate: validateTask }],
    ["AssignTask", { supportsIdempotency: true, apply: assignTask, resolveParameters: prefillAssignee }],
]);
const local = { action: (name: string) => implementations.get(name) };

// A provider with hundreds of actions can share one implementation.
const remote = {
    action(name: string): ActionBinding | undefined {
        if (!provider.canApply(name)) return undefined;
        return {
            supportsIdempotency: provider.hasKeyedReceipts(name),
            apply: request => provider.apply({ ...request, name }),
            validate: provider.canValidate(name)
                ? (parameters, options) => provider.validate(name, parameters, options)
                : undefined,
        };
    },
};
```

An owned backend can generate bindings over its existing transaction and receipt machinery.
Keep authorization, receipt checks, replay and upload handling in the common dispatcher. For
an uncertain outcome, check the guarantee for the original action and binding before retrying.
A parent's resumable handoff guarantee covers acceptance of that submission. It cannot grant
the remote action a stronger retry guarantee. During a mixed-version rollout, advertise a
global guarantee to older clients only if every callable action satisfies it.

### A check is a refresh hint

Consider fifteen pinned queries sharing one dataset. Group checks by source, authorized binding,
change scope and relevant definition. The replica owns the interval, demand and retry policy.
It checks once per interval and revalidates the affected active queries when the token changes.
A separate dataset or principal has independent progress.

1. Acquire a baseline before the first read. If the first observation follows an existing cache,
   validate that cache. A new token alone says nothing about when its rows were read.
2. On change, persist pending invalidations together with the new observation, or advance the
   observation only after repair. A crash between observing and refreshing must leave work due.
3. An unchanged token can skip a scheduled optimization. It cannot create coverage, satisfy an
   explicit refresh, advance a feed cursor or extend the hard age limit. Unknown or failed checks
   retain age-based revalidation. Denied access requires reauthorization and blocking stale reads.
4. When correctness requires every transition, require a replayable feed with retained history.
   Persist the feed position with applied state. Rebuild a snapshot after a gap and surface that
   gap to consumers that require history. Incremental view maintenance cannot recreate missing inputs.

### Adapter rollout

1. Unify the binding and share committed row application. Preserve the wire format.
2. Bind actions individually and propagate their capabilities through projection, transport and
   outbox retries. This change can proceed independently of feeds.
3. Introduce scoped change sources. Model the existing journal as one feed. Replace every
   global truthiness check on `changes` with a decision about whether a replayable feed actually
   maintains the requested coverage. Preserve fallback reads for uncovered types. Test the
   contract against the journal and a second feed with opaque positions. At this point decide
   whether to use a small PostgreSQL logical replication experiment for the second feed.
   Check consistent snapshot handoff, rollback, resume, operation IDs and expired history.
4. Add grouped checks and provider implementations with crash, revocation and multi-scope tests.
5. Consolidate the query surface as below. Generalizing selected delivery can proceed once
   scoped feeds and snapshot positions are available.

Two follow-ups depend on those contracts.

- After scoped feeds, remove the kernel-wide choice of either a parent session or an adapter
  in `ontology-replica/src/service.ts`. Choose one owner of committed updates per selection,
  independently of session-specific predictions and write handoff. Test that a peer exposing
  both a journal and a session causes neither duplicate ingestion nor double submission.
- With negotiated reads, compare live observation and delivery of the same committed query
  against full reevaluation after membership changes, reconnect and reset. Preserve coverage
  separately from the visible revision. Use this oracle for future incremental maintenance.

### Remaining work

The current adapter surface in section 5 supersedes the earlier rollout sketch.
The current implementation maintains result deltas and uses one delivery receiver.
A live parent owns the coherent domain and speculative view. Choosing multiple
independently positioned feeds remains open. A join over two feeds needs a
consistent position for each source. Replaying every intermediate result would
also require durable history beyond a rebuildable checkpoint.

## Sequencing

Two tracks. Track A unblocks the observability work; track B is the storage layering. Sizes
are relative: S (a focused PR), M (a few packages), L (needs its own design pass first).

### Track A: aggregation

A1–A4 are implemented: see [aggregation queries](../2026-12-04-aggregations/README.md), including
the gaps found while building them. A5 remains.

| Step | Work                                                                                                                      | Packages                                      | Size | Needs |
| ---- | ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- | ---- | ----- |
| A1   | Grouped-query grammar, validation, exact reference evaluator                                                              | ontology-spec, ontology-storage               | M    | —     |
| A2   | `aggregateSubset` in the contract; executor planning; `ReplicaService.query`, `LiveOntology.query`; authorization         | ontology-backend, -replica, -server, ontology | M    | A1    |
| A3   | Shared SQL compiler (dialect, column resolver), DuckDB dialect; `duckdb-ontology` read path; conformance tests against A1 | new compiler package, duckdb-ontology         | M    | A1    |
| A4   | Foundry `aggregateSubset`                                                                                                 | foundry-ontology                              | M    | A2    |
| A5   | Move Studio's dashboards onto queries; delete the REST layer                                                              | Streamline                                    | M    | A2–A4 |

### Track B: storage layering

| Step | Work                                                                                                                                                                                                                                                                                    | Size | Needs  |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- | ------ |
| B1   | Store aggregates: `aggregate` on `OntologyStorage` and an optional driver hook (like `queryGrouped`). SQL drivers compile through A3's compiler with a JSON-path column resolver; memory and IndexedDB use the executor. Owned backends get native `aggregateSubset`.                   | S–M  | A1, A3 |
| B2   | Native columns: physical tables per object type derived from the IR, DDL, definition-change migrations, backfill from the JSON layout, native indexes. The column resolver switches to columns. Design pass first: it is the deferred native-schema half of the schema-migrations spec. | L    | B1     |
| B3   | Per-type capabilities and feeds as a list in the contract and describe; one position per feed in the replica                                                                                                                                                                            | M    | —      |
| B4   | Owned per-type policy: capture `journal`/`none`, history, row retention                                                                                                                                                                                                                 | M    | B3     |
| B5   | Delivery manager into ontology-server over any feed, with snapshot-consistent positions                                                                                                                                                                                                 | M–L  | B3, B4 |
| B6   | Postgres logical replication capture, with `NativeCapture.tag`                                                                                                                                                                                                                          | M    | B4, B5 |
| B7   | DuckDB store write half, then DuckLake connection, capture and retention                                                                                                                                                                                                                | L    | B2, B4 |
| B8   | `ReplicaParent` layering: shared committed ingest, speculative extension                                                                                                                                                                                                                | M–L  | B3     |
| B9   | `execute` and `watch` over query IR, with coverage returned from entity reads and `supports` negotiation (section 7). Design pass first.                                                                                                                                                | L    | B3     |

The single public binding and shared committed row writer in section 5 can land independently
of B3. Generalizing the producer of selected delivery to additional feeds still depends on B3.

B3 and B8 touch replica scheduling. They follow `packages/ontology-replica/AGENTS.md`: oracle
tests, and a progress property paired with each safety property.

### Order

1. A1, then A2 and A3. This is the first cut for observability, and it fixes the compiler B1
   and B2 build on.
2. A4 and B1. Both are small once A2 and A3 exist.
3. B2's design pass, alongside B3. B2 is the largest unknown; B3 is independent of it.
4. B4, then B5. With B2, these unlock a telemetry ontology that writes and reads through
   DuckDB (B7).
5. B6 and B8 as needed.
6. B9 once B3 has settled capabilities. Step 1 of its migration can start earlier.
