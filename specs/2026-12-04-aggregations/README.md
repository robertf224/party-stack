# Aggregation queries

Status: v0 implemented. Grouped queries run one-shot against a backend; nothing is synced. The
storage layering this builds toward is in [backend layering](../2026-12-04-backend-layering/README.md).

## What v0 adds

### Grammar (`ontology-spec`)

`Query` gains two optional fields:

- `groupBy: { binding, keys: QueryFieldSelection[] }`. Keys are named, and `binding` exposes
  them to `select` and `orderBy` as a struct (`field("g", "status")`).
- `accuracy: "exact" | "approximate"`, valid only with `groupBy`. Exact is the default.

New expression variants:

| Variant                    | Payload                                               | Meaning                             |
| -------------------------- | ----------------------------------------------------- | ----------------------------------- |
| `count`                    | `expression?`, `distinct?`, `where?`                  | Rows, or non-null (distinct) values |
| `sum`, `avg`, `min`, `max` | `expression`, `where?`                                | Over non-null values                |
| `percentile`               | `expression`, `fraction` (0–1), `where?`              | Continuous interpolation            |
| `timeBucket`               | `expression`, `unit`, `step?`, `timeZone?`, `origin?` | Bucket start                        |

- `where` on an aggregate is SQL's `FILTER (WHERE …)`: it limits the rows that one aggregate reads.
- Time buckets: units up to an hour are fixed durations counted from `origin` (the Unix epoch).
  Days and longer follow the calendar in `timeZone` (UTC by default). Days and weeks count from
  1970-01-01 and Monday 1970-01-05; months and years from January 1970.

Validation rules:

- `where` and keys read rows and cannot contain aggregates.
- `select` and `orderBy` read the group binding, and aggregates.
- The row binding is visible only inside an aggregate's arguments.
- Aggregates do not nest, and are invalid outside a grouped query.
- Grouped queries cannot use cursor windows (`page.after`), cannot appear in `exists`, and cannot
  run in entity mode.

### Results

- An exact grouped query returns plain rows, like any subquery.
- With `accuracy: "approximate"`, it returns `{ rows, approximate, truncated }`, or
  `{ row, approximate, truncated }` for cardinality `"one"`.
- Exact queries never return estimates or drop groups. A backend that cannot answer exactly
  fails instead.
- Without keys there is exactly one row, even over no input rows: count 0, other aggregates
  missing.

### Execution

- **Shared executor (`ontology-storage/query`).** It groups rows in memory as the reference
  semantics (`evaluateGrouped`). When a reader has `aggregateSubset` and every part lowers exactly,
  it pushes the query down instead (`pushGrouped`).
    - Lowering: the filter becomes a storage filter; keys and aggregate arguments become row paths,
      time buckets or literals.
    - Aggregates are sent as named measures, and their values are mapped back to the expression
      nodes that asked for them.
- **Pushdown or fail.** A provider backend built with `makeOntologyBackend` pushes grouped
  queries down; one it cannot aggregate fails `NotImplemented` rather than reading every row.
  Owned storage evaluates them in memory. There is no setting for this yet: a per-query opt-in
  to evaluate remote rows can come with the planner's `supports` and `execute`.
- **Backend contract.** `aggregateSubset?(AggregateSubset) → AggregateSnapshot`, wrapped by
  `guardBackend` and the replica's definition checks.
- **App API.** `ReplicaService.query` and `LiveOntology.query(document, { inputs, signal })`.
    - A child replica passes one-shot queries to its parent, so a tab's query crosses the worker
      over the existing `Query` RPC.
    - Nothing is installed in the replica.

### Adapters

- **`ontology-sql`.** Compiles storage subsets and aggregate queries to parameterized SQL through
  a `SqlDialect` and a column resolver. Only a DuckDB dialect exists so far.
    - Predicates are two-valued, as storage filters are.
    - Time buckets compute the same boundaries as the reference.
- **`duckdb-ontology`.** A read-only backend over DuckDB relations (tables, views,
  `read_parquet`), with an injected executor and an in-process `@duckdb/node-api` executor.
    - A property test checks it against the reference evaluator over random data: keys, local-day
      and fixed buckets, filters, distinct counts, percentiles, windows and plain subsets.
- **Foundry (`foundryAggregate.ts`).** Uses the object-set aggregate endpoint over a filtered
  base object set; object loads use the object-set `loadObjects` endpoint the same way.
    - Keys map to Foundry groupings:
        - property keys: `exact`;
        - fixed buckets from the epoch, and single UTC calendar units: `duration`;
        - local or multi-step calendar buckets: `ranges` over the time bounds in the filter.
    - Aggregates map to Foundry metrics:
        - `count(expression)` becomes a count with a not-null filter;
        - distinct counts use `exactDistinct`, estimated with `approximateDistinct` when allowed;
        - percentiles use `approximatePercentile`, under approximate accuracy only.
    - Each distinct aggregate filter is its own request, joined on the group keys; the unfiltered
      request lists the groups.
    - The response's `APPROXIMATE` accuracy and `excludedItems` set the flags.

### Typed queries (`ontology-spec/query`)

Codegen emits `generated/query.ts`, exporting `query = queryBuilder<Ontology>()` for the
ontology's generated types. Expressions and aggregates are plain functions from
`@party-stack/ontology/query`. `LiveOntology.query` takes one query, resolving to its rows, or a
record of queries run together.

```ts
import { query } from "./ontology/generated/query";
const byStatus = query({ inputs: { projectId: o.string({}) } })
    .from({ task: "Task" })
    .where(({ task, $inputs }) => eq(task.projectId, $inputs.projectId))
    .groupBy(({ task }) => ({ status: task.status }))
    .orderBy(() => count(), "desc")
    .select(({ status, task }) => ({ status, count: count(), points: sum(task.estimate) }));
const rows = await ontology.query(byStatus, { inputs: { projectId } });
// rows: { status: string | undefined; count: number; points: number | undefined }[]
```

`LiveOntology.liveQuery` takes the same arguments and keeps the query live through the view's
replica (`ReplicaService.watchQuery`), optimistic writes included, as a store (`get`,
`subscribe`, `ready`). The same query with the same values for the inputs it reads returns the
same handle, and a handle stays live a few seconds after its last subscriber leaves.
`@party-stack/ontology-react`'s `useLiveQuery(ontology.liveQuery(byStatus, { inputs: { projectId } }))`
suspends until the first result; it and `useLiveQueryState` keep the previous result, marked
`stale`, while new inputs load.

Every replica evaluates a watched document over its own state, in one transaction per
evaluation, and holds demand for the subsets it reads. It evaluates again only after a change to
a row it read or one that now matches a filter it read through. Its results name the roots that
are still pending, so a screen shows complete roots while the rest sync. A primary-key lookup
whose row is already local counts as answered.

- **Discovery.** A replica with its own source finds the subsets a level per pass (correlated
  subsets appear once their parents are local), and loads per-row lookups on one link as one
  `in` subset.
- **From a parent.** A child replica whose upstream endpoint has a replica (an app's child of its
  worker's replica) asks it once per document for a plan (`WatchQueryPlans`). The parent
  evaluates the document itself and answers once that evaluation is complete, again whenever the
  plan changes. A root that read few rows is planned as its subsets: the child holds them, their
  rows arrive over its ordinary delivery stream (snapshots, then row patches), and the child
  evaluates the root and predicts its own actions over them. A root that read more than
  `LOCAL_ROW_LIMIT` (200) rows, such as an aggregate over a whole type, is planned as its value:
  syncing every row to count them would cost the app far more than the answer.

This is section 7 of the backend layering spec's strategy 1 ("sync and evaluate locally")
without its `execute` negotiation: subsets are still the request, and evaluation is not
incremental. A parent re-runs the document on a relevant change and sends the plan again only
when it differs.

- **Names.** The key in `from({ task: "Task" })` is the row's binding in the IR and in every
  callback. A grouped query's callbacks read each key by its name, next to the rows; the IR
  binds the group as `<rows>Group` (`taskGroup`). Callbacks also read `$inputs` and `$context`, so
  no row or key can take those names, a key can't take the rows' name, and a nested query can't
  reuse a name its ancestors use.
- **Conditions.** `caseWhen({ when, then }, …, { else })` picks a value, like SQL's `CASE WHEN`;
  its type is the union of the branches', plus `undefined` without `else`.
  `...selectCase({ when, then: { fields } }, …, { else })` includes fields by condition, nested
  queries included, which run only when their branch holds. The row type is a union with one
  object per arm, each listing the other arms' fields as `undefined`. A plain discriminant in
  each arm (`{ kind: "bug", … }`) narrows it, like a GraphQL union's `__typename`. As with
  TanStack DB's row spreads, the type is the arms' fields while the runtime object holds one
  hidden key per case, so several spreads combine: every arm of one with every arm of the other.
  A struct can't hold one.
- **Time buckets.** `timeBucket(value, { unit, timeZone, origin })` takes expressions, so the time
  zone can be an input.
- **References.** Rows are proxies: each property read is a reference one level deeper, so
  `project.site.city` reads a struct field. The expression underneath sits behind a symbol, so no
  property name clashes with it.
- **Links.** `from({ tasks: related(project, "tasks") })` follows a link by name. The type
  generator now emits each type's links (`links: { Project: { tasks: { objectType, cardinality } } }`).
  Use `first()` for a link that reaches one row: the builder has no runtime link definitions.
- **Lists and structs.** `map({ label: task.labels }, ({ label }) => …)` names its element like
  `from` names a row. A plain object in `select` becomes a struct.
- **Whole rows.** A query without `select` returns whole objects, typed as the object type. It
  compiles to one hidden selection of the row binding (`~row`), which the result unwraps.
  Documents validated in entity mode, which name objects rather than return values, reject that
  field, so pins and policy grants compile with `entityMode: true`: an unselected query selects
  nothing, and each consumer gives that its meaning. Pins retain the whole object; a policy grant
  exposes only its primary key. A grouped query must select.
- **Plain values.** Strings, numbers, booleans, `null`, timestamps and dates in a selection or
  struct are literals, typed as written: `{ kind: "task", since }`. `literal()` is for operands
  whose plain form would be ambiguous.
- **Inputs.** Declared where queries start, since the document declares them:
  `query({ inputs: { projectId: o.string({}) } })`. Codegen fixes the ontology type, so the input
  types are inferred from the call. Callbacks read them as `$inputs`, next to the rows; nested
  queries read them through the closure. Every query from that start requires them all, read or
  not, and the caller supplies values when it runs: `ontology.query(q, { inputs })`. Each
  expression's type carries the inputs it reads, so `QueryInputs<typeof q>` names them and
  `ontology.query` requires them, typed. Two declarations of one name with different types fail.
- **Pins.** `definePin` takes a typed query, or a record of them, and its inputs become the
  pin's: `definePin("downloadProject", { query: { project: … } })`.
- **Several roots.** A record of queries is one document with a root per key:
  `ontology.query({ totals, projects })`. A single query runs as a document with one root.
- **Context.** Callbacks read it as `$context`, next to `$inputs`: `$context.userId` reads the
  context the server binds to the session, typed by the ontology's context. The caller doesn't
  supply it, so queries don't require it. It is constant within a query, so it fits any scope.
- **Scope.** Expressions carry their value type and scope (`row` or `group`). A row read outside
  an aggregate, an aggregate in a filter, and an aggregate of an aggregate are type errors.
- **Results.** `aggregate` (no keys) returns exactly one row, `first()` a row or `undefined`, and
  `approximate()` the `{ rows, approximate, truncated }` wrapper. `QueryResult<typeof q>` names
  the type.
- The low-level builders, validation and evaluation helpers moved to `ontology-spec/query/ir`.

### Issue tracker

The sidebar's "Issue stats" panel builds three grouped queries with the typed builder and runs
them through `LiveOntology.query`:

- counts by status;
- totals, with a filtered count and a distinct count;
- completions per UTC week.

It refreshes when the issue list changes.

## Known gaps

1. **Authorization.** Servers that project a policy view evaluate grouped queries in memory over
   that view. That is exact and safe, but it pushes nothing down: a proxy over a remote provider
   would read every visible row. Pushdown under a policy needs the policy's row filter folded
   into the aggregate's `where`.
2. **Correlated grouped subqueries.** Counts per parent row (a grouped `sub` over `related`) are
   evaluated per parent. Batching them into one query grouped by the link key, and pushing that
   down, is not done.
3. **Foundry.** Checked against a live ontology through the issue tracker:
    - exact grouping;
    - UTC week durations, which return empty buckets the adapter now drops;
    - per-aggregate filters fanned out into separate requests;
    - `exactDistinct`;
    - an input-scoped filter.

    Still to verify:
    - the percentile scale: v0 sends `fraction × 100`, following Studio's working requests;
    - range group keys, for local-day buckets;
    - behavior past 10,000 groups.

4. **DuckDB.**
    - `loadSubset` rejects keyset windows (`page.after`).
    - Struct columns use a dotted default resolver.
    - The backend is read-only.
5. **Grammar deferred from v0.** `having`, `rangeBucket` with explicit boundaries, `distinct` on
   `sum`/`avg`, ordered aggregates, and aggregates over aggregates.
6. **Top-N groups on Foundry.** Foundry's aggregate endpoint can't order or limit groups, only
   cap them (`maxGroupCount`). Ordering by an aggregate with a limit (the 10 projects with the
   most issues) fetches every group and sorts it in the executor. SQL backends could take the order
   and limit in `aggregateSubset`; that's a small addition.
    - When the group key is a link to an object type, `loadObjects` with a `withProperties`
      derived count over the link, ordered by it, with a page size, answers top-N in Foundry. That
      needs a planner rewrite from "group issues by project" to "projects, with a count of their
      issues". Whether `orderBy` accepts a derived property is unverified.
    - It doesn't help for property or time-bucket keys.
7. **Developer experience.**
    - There is no React hook: apps call `ontology.query` directly.
    - `related` can't tell at runtime that a link reaches one row, so to-one links need `first()`.
      Generated link definitions at runtime would let it pick the cardinality itself.
    - Fragments (`defineFragment` over typed queries) are not built. A fragment would be a
      function from a row reference to a selection, included in a parent as a nested query keyed
      by the row. Delivering its data apart from the parent's needs our own live queries.
    - Fragment arguments can start in user space: a fragment is a function, so its arguments are
      parameters. Passing an expression or one of the parent's inputs keeps the document the same
      for every value; passing a plain value bakes in a literal. `defineFragment` could later
      declare typed arguments, like `.inputs`, accepting either. The IR needs nothing new, since
      arguments are substituted into the parent's query.
    - Not typed yet: `exists`, `lookup`, a link read as a list value, cursor pages
      (`page.after`), sources in another ontology, and plain values as document roots. Use the IR
      builders for these.
    - Plain values as roots (`ontology.query({ me: $context.userId, tasks })`) need the record
      types and `isTypedQuery` to accept expressions, and a check that the engine evaluates field
      selections at the document root. Deferred until a use needs it.
    - `exists`: the typed form is small (`exists(query.from(…).where(…))`, reading outer rows
      through the closure). The local engine evaluates it, and policies' action checks use it.
      Neither backend pushes it down: Foundry's filter translation drops it to a superset, and the
      SQL compiler leaves it as a residual. SQL could compile a correlated `EXISTS` over the
      other type's table; Foundry can answer an `exists` that follows a link with a search-around
      on an object set, now that the adapter reads object sets.
    - Cursor pages: `.paginate(n)` would return `{ rows, next }`, adding hidden selections for
      the last row's order values and key, and `.after(next)` the next page. The IR holds
      `page.after` as literal values, so each page is its own document; taking an expression
      there would let a cursor be an input. Paginating one parent's nested rows is a separate
      root query for that parent. Live lists grow their limit instead. `useListFragment` in
      `db-fragments` already does both over TanStack DB: it shows the page the parent included,
      re-roots the child query over its sources with the parent's key bound, and grows that
      root's window with `useLiveInfiniteQuery`.
    - Policies: object grants compile from a record of typed queries with `compileQuery`, and
      the authorization docs show that. Action checks, parameter bindings and additional reads
      take the operation's parameters, so they still use the IR builders. A `definePolicy<O>`
      could type checks from each action's generated parameters, with typed `lookup` (an
      object-reference input read as `$inputs.project.adminIds`) and `exists`, and accept typed
      object grants directly.

## Next

- Move Studio's observability dashboards onto `LiveOntology.query` and delete the Foundry REST
  query module. Pair it with verifying gap 3.
- Apps that import the IR builders from `…/query` move to `…/query/ir` when they upgrade.
- [Functions in queries](../2026-12-05-functions-in-queries/README.md) is a design draft.
- Then take up the storage layering (B1 onward in the layering spec). B1 gives owned SQL storage
  native `GROUP BY` through `ontology-sql`.
