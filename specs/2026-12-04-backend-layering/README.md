# Backends, stores and change feeds: future layering

Status: draft for discussion. Nothing here is implemented. It records the target the
aggregation work (v0) should line up with. It extends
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
apps ── LiveOntology ── replica (store: IndexedDB / SQLite / OPFS)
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

This is the evolution of today's `OntologyBackendService`. It keeps the same reads and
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
    readonly queryFunction?: (name: string, parameters: Record<string, unknown>) => Effect<unknown, BackendError>;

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
    queryFunctions,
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

The owned backend implements the same contract as Foundry. It also implements two optional
methods only it can serve today, `subscribeSelection` and `acknowledgeDelivery`. Those are
backed by a delivery manager (`makeDeliveryManager` in `ontology-backend/src/delivery.ts`)
that reads the owned journal and the owned tables. So selected delivery to a child replica
works only when the server's backend is owned. For anything else, ontology-server runs a
replica over the backend (role `replica`) and serves that replica's state.

The target moves the delivery manager into ontology-server, as a component over any backend
that offers:

- **a feed** for the selected types;
- **snapshots consistent with a feed position**: `loadSubset` returns the position its rows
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
const backend = makeOwnedBackend({ ir, store, mutators, maintenance: false }); // alarms run sweeps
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
- **Views:** the child's selected subsets and action IDs, with a generation number.
  `updateView` changes them in place.
- **Acceptance:** `accept` moves a child's outbox action into the parent's outbox. The child
  keeps it, marked as included, until its final outcome.
- **Acknowledgements:** let the parent collect delivery state.

For example, a browser tab is a child of a SharedWorker replica, which is a child of a Foundry
backend. The tab sees the worker's predictions immediately, and its actions go through the
worker's outbox.

Today a replica has two kinds of upstream:

- `committed`: a backend. Snapshots through `loadSubset`, and the journal through `changes.pull`.
- `speculative`: a parent replica over `OntologySource`. That's sessions and views, selected
  delivery frames (`snapshot` and `patch`), acceptance of the child's actions, and
  acknowledgements. Frames carry the parent's predictions and action records as well as
  committed rows.

The target reconciles them by layering, not by flattening:

```ts
/** A parent is a backend for committed state, plus a speculative extension. */
interface ReplicaParent extends OntologyBackend {
    readonly speculative: {
        readonly openClient: (resume?: ClientToken) => Effect<ClientLease, BackendError>;
        readonly subscribe: (session: ClientSession, view: ClientView, resume?: DeliveryPosition) => Effect<DeliverySubscription, BackendError, Scope>;
        readonly updateView: (session: ClientSession, view: ClientView) => Effect<void, BackendError>;
        readonly accept: (submission: ClientSubmission) => Effect<void, BackendError>;
        readonly acknowledge: (position: DeliveryPosition) => Effect<void, BackendError>;
    };
}
```

- **Shared:** subsets and demand, one-shot reads (`query`, `aggregateSubset`), and committed
  change batches. A delivery frame's committed part is a `ChangeBatch`, so the replica has one
  ingest path for committed changes, whatever their source.
- **Parent-only:** predicted overrides, pending action records, and outbox handoff. A backend
  has no predictions, and a child's actions are accepted into the parent's outbox, not
  applied.
- **Why not flatten:** Zero and Electric keep the same split. Upstream is database
  replication; downstream is a sync protocol with client mutation state. Flattening would
  either push speculative concepts into Foundry's adapter or drop them from parent sync.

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

A backend reports feeds in `describe` (section 1): each feed's id and object types, and for each
type, `freshness: { kind: "feed", feed }`. The replica consumes a feed with `pull(position)`
and `watch` wake-ups, and persists one position per feed.

Feeds take precedence over `watch`. For each object type a fragment reads, the planner checks:

1. **The replica consumes a feed for the type.** The store has every row and stays current, so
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

A planner chooses one of two strategies for each part of a live query:

1. **Sync and evaluate locally.** Execute in entity mode, record the coverage, and maintain the
   result incrementally from the store. This works offline and costs storage. It is today's path,
   without the waterfall.
2. **Execute remotely.** Execute in result mode, and run it again when `watch` reports an
   invalidation or a poll is due. Nothing is covered. This is today's path for grouped queries,
   and the only path for types whose freshness is `none`.

One-shot queries (`LiveOntology.query`) use strategy 2, except where the replica already covers
what the query reads.

### Negotiation

The planner never calls `execute` to find out what a backend can do. It asks `supports`, which is
pure, bottom-up over the query tree, like DataFusion's `supports_filters_pushdown`, Spark's DSv2
pushdown interfaces and Calcite's rules:

- It offers each operator together with the operators below it that the backend has already
  accepted.
- `exact`: the backend runs the operator, and the fragment grows.
- `residual`: the backend runs a weaker filter, and the executor applies the rest. For example,
  a backend that matches prefixes but not general patterns runs `like 'ab%c'` as a prefix match
  on `ab`.
- `unsupported`: the fragment stops growing, and the executor runs that operator over its result.

The plan is then the largest accepted fragments, each executed once, with the shared executor
running whatever the backend refused. A round trip per parent row happens only where a backend
refused a correlated operator.

For example, counting a project's issues per status:

- DuckDB or Postgres accept the whole query: one `execute`.
- Foundry accepts the issue filter and the grouping: one `execute`, as today's `aggregateSubset`.
- A backend that can filter but not group: one entity-mode `execute` for the issues, grouped by
  the executor.

`supports` has no I/O, so planning never blocks and gives the same plan every time.
Capabilities that depend on a definition (whether a property is searchable, for example) come
from `describe`.

### The whole contract

With all of this, a backend adapter implements:

```ts
interface OntologyBackend {
    readonly sourceId: string;
    /** Per-type freshness and the feeds, which may need metadata reads first. */
    readonly describe: Effect<BackendDescription, BackendError>;

    // reads
    readonly supports: (query: Query) => Support; // pure: can it execute this, can it watch it
    readonly execute: (query: Query, options: ExecuteOptions) => Effect<ExecuteResult, BackendError>;
    readonly watch?: (query: Query, options: ExecuteOptions) => Effect<Stream<WatchEvent>, BackendError, Scope> | undefined;

    // feeds, by the ids describe reports
    readonly feed?: (id: string) => ChangeFeed; // pull(position) and wake-ups

    // writes and the rest, unchanged
    readonly applyAction?: (request: ActionRequest) => Effect<ActionReceipt, BackendError>;
    readonly validateAction?: …;
    readonly resolveActionParameters?: …;
    readonly executeFunction?: …; // until functions are callable from queries
    readonly attachments?: BackendAttachments;
    readonly encrypted?: BackendEncryptedValues;
}
interface BackendDescription {
    readonly types: Record<string, { readonly freshness: Freshness; readonly writes: boolean }>;
    readonly feeds: readonly { readonly id: string; readonly objectTypes: readonly string[]; readonly filters?: boolean }[];
}
```

- **Required:** `describe`, `supports`, and `execute` for single-subset queries in entity mode.
  A read-only provider with nothing to watch implements only those three.
- **`watch` and `feed`** are how a backend keeps reads fresh: `watch` per query, `feed` per
  object type. A backend offers whichever its source has, or neither.
- **Feeds are listed in `describe`** rather than as a fixed array on the backend, because finding
  them can need I/O, as Foundry's datasource check does. `feed(id)` returns the pull and wake-up
  hooks for one of them.
- Section 1's interface is the step before this one: per-type freshness and feeds, still with
  `loadSubset`, `aggregateSubset` and `watchSubset`.

### Migration

1. Add `execute` and `supports`. Implement `loadSubset` and `aggregateSubset` as calls to it, so
   adapters can move one at a time. Move the executor's lowering checks (today's `pushGrouped`
   exactness test) behind `supports`.
2. Return `covered` from entity-mode reads, and let pins and the demand cache send a whole query
   instead of one subset at a time.
3. Add `watch`. Entity reads keep `watchSubset`'s guarantee: changes are registered before the
   snapshot is read. Result reads start with invalidations; backends with incremental views
   (Materialize, Postgres IVM) could later send result diffs.
4. Remove `loadSubset`, `aggregateSubset`, `watchSubset` and the backend's `query`.

### Open questions

- Is the backend's `query` (a whole document) just the largest fragment, or does authorization
  need it as a separate entry point?
- How do coverage positions work for a fragment that joins types fed by different change feeds?
- Should `supports` answer per object type, so a backend can accept a fragment for one type and
  refuse it for another?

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
