# Read limits

A live query normally asks its source for the first `offset + limit` rows. When the source cannot
apply its sort or filter, such as a locale sort or `upper()`, or when the query has no limit, the
view has to load every row the filter matches and answer the query itself. Two numbers say how
many rows one read may load:

- `maxOverfetchFactor`: a read with a limit may load this many times its `offset + limit`. At
  least 1. `1.2` lets a list of 50 load 60 rows; `Infinity` leaves only `maxUnboundedRows`.
- `maxUnboundedRows`: no read loads more than this many rows unless it asks for more itself, and
  a read without a limit loads up to this many. A nonnegative integer or `Infinity`. It also caps
  the overfetch factor: with `maxOverfetchFactor: 100` and `maxUnboundedRows: 10_000`, a list of
  500 loads up to 10,000 rows, not 50,000.

A read that needs more fails with a `NotImplemented` `BackendError` that says what to change and
names properties and functions, never the values compared, rather than answer from part of its
rows. To tell, it loads one row past its budget. A list that outgrows its budget after it loaded
reports the error in its health ([Errors](#errors)).

```ts
const ontology = await createLiveOntology({
    ir,
    backend,
    maxOverfetchFactor: 1.5,
    maxUnboundedRows: 5_000,
});
```

## Defaults

Each limit defaults to the source's own `readLimits`, over RPC too. A
[Foundry backend](../foundry-ontology/README.md#read-limits) holds reads to
`maxOverfetchFactor: Infinity` and `maxUnboundedRows: 10_000` unless configured otherwise, so
views of it do the same. A source that declares no limits, such as owned storage, leaves its views
unlimited unless they set their own.

A caller or view can narrow either limit. If the backend sets a stricter limit, it wins.
To opt out entirely, set both limits to `Infinity` at every layer that applies them.

## What a live query loads

| Live query                                                    | Loads                                   |
| ------------------------------------------------------------- | --------------------------------------- |
| A limit, a stored filter and a lexical sort                   | Its window, however large               |
| Primary keys that fit its budget, whatever the sort           | Those rows                              |
| No limit and a filter that names primary keys                 | Those rows, however many                |
| A limit with a locale sort, or a computed filter like `upper` | Up to its budget, then answered locally |
| A limit TanStack DB removes before the view sees it (below)   | Up to `maxUnboundedRows`                |
| No limit                                                      | Up to `maxUnboundedRows`                |
| A limit of 0                                                  | Nothing                                 |

The budget starts at `offset + limit`. Multiply by the factor and round down, then cap
the extra rows at `maxUnboundedRows`. An explicit request always gets its own window.
For example, a factor of 1.2 and a limit of 50 allow 60 candidates. A replica may keep up to
10 spare rows within that allowance. At a factor of 1 it asks for exactly 50. Growing the
window can reuse a known prefix. The tail gets the remaining allowance after subtracting
the retained rows. Retries and refreshes are separate reads.

The native query planner carries the original window through a computed filter or order.
If it cannot decide from the candidates it can afford, it fails the read. An overflow
probe uses one extra row and cannot become another padded window.

## TanStack DB collections

TanStack DB removes the limit itself from a query with `fn.where`, a computed sort, a custom
comparator, an inner join, grouping or `distinct`, so the view sees a read without a limit.

TanStack DB can also follow a limited query's reads with ones that carry no limit: rows that tie with
the window's last one, for a list with a join, and every matching row after a read fails or a row
moves while the list first loads. They come from the same subscription, which remembers its
limit, so they get the same budget. A joined list that grows by loading more rows after its first
ones gets that budget too: open it with a larger limit if it needs more.

## Errors

`NotImplemented` means the query, the data or the limits have to change. Other queries on the
same type keep working, and the answer does not depend on what else is on screen.
`Unavailable` with `retryable: true` means you can retry, such as a list that fell back to every
matching row after a read failed.

If a list loaded within its budget and more rows come to match later, its collection's `health`
reports the same error while they do, and clears it once they fit again. As for any sync problem
after a first load, the rows it has stay. Check `health` where a list must never show part of its
rows.

## One-time reads, pins and other reads

`ontology.query` and `ontology.liveQuery` share the replica's read limits. A query with
`consistency: "local"` and a `cachedObjects` collection read resident rows only.
A source applies its own limits to each read that reaches it, including downloads and policy
queries. A pin of more than `maxUnboundedRows` unnamed rows needs a larger budget.
A budget counts rows returned across a read boundary. It does not count rows the database
examines internally or bound the lifetime size of a subscription.

Each read has its own budget, so a query with several reads, a retry or a refresh can load more
rows in all.

## Other limits for one collection

Use `makeReplicatedCollection` to tighten limits for one collection over the same replica.

```ts
import { makeReplicatedCollection } from "@party-stack/ontology/tanstack";

const smallTaskList = makeReplicatedCollection<{ id: string }>({
    id: "small-task-list",
    replica: ontology.replica,
    objectType: "Task",
    getKey: (task) => task.id,
    maxUnboundedRows: 100,
});
```
