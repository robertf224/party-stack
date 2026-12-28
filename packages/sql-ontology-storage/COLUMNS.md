# Storing module objects in SQL

Install a versioned module in an SQL-backed runtime. The same installation plan
works on SQLite and PostgreSQL. Use the runtime's existing Tables service for
both installation and subsequent calls.

```ts
Effect.gen(function* () {
    const tasks = implementation({
        revision: "2026-12",
        ontology: tasksIR,
        indexes: [
            {
                name: "queue",
                objectType: "Task",
                kind: "ordered",
                expressions: [inputPath("owner"), inputPath("rank")],
            },
            { name: "label", objectType: "Task", kind: "membership", expression: inputPath("labels") },
            {
                name: "length",
                objectType: "Task",
                kind: "ordered",
                expressions: [Expression.length({ expression: inputPath("labels") })],
            },
        ],
    });

    const backend = yield* makeOwnedBackend({ module: tasks });
});
```

An existing unversioned store requires explicit adoption. For example, pass
`adopt: ["2026-12"]` when the old stored definition matches this version.
For a different source version, supply the corresponding transition and adopt
the matching source. Use `expected` to guard a deployment against stale state.
The installer migrates existing rows in pages, retaining ad hoc indexes and
their uniqueness constraints. All pages in an atomic installation share the
activation transaction. A failed deployment rolls back data, DDL and catalog.

## What is stored

- A module has a physical relation for each object layout. Each top-level scalar
  uses a column named by a digest of its stable ID. Numeric and boolean properties
  use their SQL values directly for ordering, including optional fields. PostgreSQL
  stores booleans natively and SQLite
  uses 0 and 1. Dates and instants use ISO text at full precision. SQL table names include the driver prefix and a digest
  of the object layout identity. A row rewrite allocates a separate generation.
- PostgreSQL creates a domain per named scalar and physical table. A representable
  string enum also gets a database check. Other ontology constraints still run in
  the codec. A one-dimensional list of required scalars uses a native array, including
  arrays of domains. The driver reads array text through the PostgreSQL array parser
  so a pool needs no global, deployment-specific OID registrations. Column and domain
  comments record logical names. Physical identifiers remain stable across renames.
- `data` holds a sparse remainder including unsupported lists, maps, attachments, opaque
  encrypted values, explicit nulls and text such as a string containing NUL.
  A null cell alone cannot distinguish every missing or exceptional value.
  Scalar projections read the remainder only if a selected cell needs it.
  A request for complete entities still gets every field. `stored_bytes` tracks
  the size of the portable encoding for accounting across drivers.
- The installed layout is part of the database's table definitions. Each
  transaction obtains it with the existing version check. Pure compiled codecs
  are reused only for byte-identical descriptions. Module names and field names
  pass through the storage codec, never directly into SQL as identifiers.
- Very wide objects beyond the driver's column limit stay on generic rows.
  Unversioned data and infrastructure such as receipts and outboxes use
  generic tables. A bridge with a low bind limit can expand a single wide row
  in SQL. The normal batch path counts actual columns per statement.

## Choosing an access path

The query planner offers complete documents to the optional native executor,
then lowers independent roots and identifies required fields. SQL resolves those
fields against this transaction's layout. A declared compound B-tree stores the
complete order with the primary key as the final tie-breaker. Ascending keyset
windows can use one row comparison. Mixed directions expand into comparisons
at each key. Unsupported predicates still get exact residual evaluation.

Optional object properties accept absence. Optional action parameters also admit
explicit null and live in separate payloads. A nullable number or boolean column
can therefore use SQL NULL for absence. The compiler handles membership, negation,
cross-column comparisons and cursor ties with explicit presence tests. A numeric
or boolean group can decode its empty bucket directly as undefined. Generic Tables
retain their own distinction between null and missing values.

PostgreSQL creates these optional index components with `NULLS FIRST`. SQLite
already uses this order. Each query can request a different order. Older physical
descriptions keep using encoded comparison columns until an installation upgrades
their indexes in a single transaction. A failed switch preserves the old reader.

Canonical keys maintain the portable order of UTF-16 strings, dates and
nanosecond timestamps. A length index counts duplicate list elements.
Membership has one physical row per distinct element and key, indexed in both
directions. Updating the object updates its membership in the same transaction.
Ad hoc indexes can coexist with declared indexes. Avoid B-tree indexes on very
long text. PostgreSQL imposes a per-entry size limit.

An existing native logical publication has to cover every target relation and
its scalar columns. The owned constructor validates this before committing
activation. Keep old physical tables until the application has drained users
of the old generation, then call `retireLayouts`.

## Checked scalar projections

An exact root window can select individual columns, scalar literals and supported
casts together. SQLite and PostgreSQL handle decimal text to integer, canonical
boolean text to boolean, integer to double and integer or boolean to text.
Numeric guards prevent a provider from accepting a malformed prefix or silently
truncating an input. The portable checker enforces signed 32-bit range and
handles uncommon inputs such as unusually long runs of leading zeros.
A stored exception in the sparse remainder uses the same checker.

The planner applies the exact filter, order and page before evaluating these
conversions. A bad value outside the window cannot fail the result. Field grants,
residual predicates, entity requests and unsupported expressions keep the
portable path. This optimization accelerates eligible query previews. The
migration installer still validates all source rows against the new definition.

## Reducing results in the database

On both SQL engines, the planner can lower a positive correlated existence test
to a semijoin. The inner equality must connect an integer or canonical string key
to a primary key, with exact residual predicates on each side. Matching several
children produces one parent. Root offsets and limits run after the existence
test. The SQL optimizer chooses a join strategy. Per-parent windows use a separate
partitioned row-number plan.

Eligible reductions use `GROUP BY`, filtered counts, distinct counts, numeric or
canonical-text extrema and bounded integer sums and averages. Group ordering and
final pages retain the document executor's tie break. The driver can decline a
plan if it cannot distinguish missing values, represent text or bound arithmetic
error. Floating-point summation remains in the portable evaluator. Grouping,
authorization and joins are planned from the query document alone. No action
program or stored procedure is needed.

## Measured workload

From the repository root, build with `vp run @party-stack/sql-ontology-storage#build`.
In this package run `node benchmarks/columns.mjs sqlite 100000` or
`node benchmarks/columns.mjs pg 100000`. Repeat with 10000. The latter database
uses `PARTY_STACK_TEST_POSTGRES_URL` for a disposable test server and creates
then drops its own isolated schema. The benchmark includes plans in its JSON.

Local run on 2026-12-20 using in-memory SQLite and loopback PostgreSQL 18.
Each read used the public Tables query path and the same object codec.
Three warm-ups and 20 timed samples per layout alternated the read order.
Every result was compared with the snapshot evaluator. A page held 101 rows.
The deep cursor started 82% into the ordered dataset. Times are milliseconds
(median / p95) and include SQL and decoding.

| Engine and rows    | Two independent projection indexes | Typed table with a compound index |
| ------------------ | ---------------------------------: | --------------------------------: |
| SQLite 10,000      |                        7.73 / 7.95 |                       0.93 / 1.16 |
| SQLite 100,000     |                      91.54 / 94.56 |                       0.93 / 1.22 |
| PostgreSQL 10,000  |                        7.33 / 7.76 |                       3.29 / 3.56 |
| PostgreSQL 100,000 |                      66.83 / 73.00 |                       3.16 / 4.05 |

At 100,000 rows PostgreSQL used an index scan touching 106 buffers. The
baseline used an incremental sort and touched 87,666 buffers. Both the physical
representation and available index changed. This workload measures their combined
effect. The gain is concentrated in deep pages. Single-key reads stayed close
(SQLite 0.075 and 0.079 ms, PostgreSQL 0.883 and 0.814 ms). Loading 100,000
objects took about 1.89 seconds for both layouts in SQLite and 3.85 and 3.41
seconds in PostgreSQL. These measurements exclude network delivery and UI work.
