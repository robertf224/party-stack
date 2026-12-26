# Read limits

A replica normally asks its source for the first `offset + limit` rows. When the source cannot
apply its sort or filter, or when the query has no limit, the
planner may need more candidates to answer the query. Two numbers say how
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
reports a [query error](#errors).

```ts
const ontology = await createOntologyReplica({
    ir,
    backend,
    maxOverfetchFactor: 1.5,
    maxUnboundedRows: 5_000,
});
```

## Where the budget applies

Remote reads default to a factor of 2 and a ceiling of 10,000. A replica uses its
direct adapter's declared limits when available. In that planner a view can tighten
either dimension. On-device sources (`networks: []`), including an owned store or
a worker, have no default network budget. Explicit limits still apply. Set both
values to `Infinity` to opt out where the adapter permits it.

Each side of an RPC chooses its own budget. Neither the description nor a query or
subscription request carries the other side's settings. An explicit page in the
query still describes the rows the caller wants.

For example, the server can allow a factor of 8 while the device uses 2. Given a
computed order and a limit of 50, a committed query may examine 400 candidates on
the server and send the best 50. If the replica must instead sort locally, it can
pull 100 candidates and one overflow probe. If the 101st exists and all candidates
are needed, the replica reports an error. A server-side query remains subject to
the server's own policy even when the device sets both values to `Infinity`.

## What a live query loads

| Live query                                          | Loads                                   |
| --------------------------------------------------- | --------------------------------------- |
| A limit, a stored filter and a lexical sort         | Its window, however large               |
| Primary keys that fit its budget, whatever the sort | Those rows                              |
| No limit and a filter that names primary keys       | Those rows, however many                |
| A limit with a computed order or a residual filter  | Up to its budget, then answered locally |
| No limit                                            | Up to `maxUnboundedRows`                |
| A limit of 0                                        | Nothing                                 |

The budget starts at `offset + limit`. Multiply by the factor and round down, then cap
the extra rows at `maxUnboundedRows`. An explicit request always gets its own window.
For example, a factor of 1.2 and a limit of 50 allow 60 candidates. A replica may keep up to
10 spare rows within that allowance. At a factor of 1 it asks for exactly 50. Growing the
window can reuse a known prefix. The tail gets the remaining allowance after subtracting
the retained rows. Retries and refreshes are separate reads.

The native query planner carries the original window through a computed filter or order.
If it cannot decide from the candidates it can afford, it fails the read. An overflow
probe uses one extra row and cannot become another padded window.

## Errors

`NotImplemented` means the query, the data or the limits have to change. Other queries on the
same type keep working, and the answer does not depend on what else is on screen.
`Unavailable` with `retryable: true` means you can retry, such as a list that fell back to every
matching row after a read failed.

A live query that fails reports a snapshot with `status: "error"`. A subscription
with callbacks receives `onError`. With `useLiveSuspenseQuery`, catch the failure
in an error boundary. Start a new subscription after correcting the query or budget.

## One-time reads, pins and other reads

Pull-through `ontology.query` and `ontology.liveQuery` share the replica’s read limits. A query with
`readFrom: "local"` reads resident rows only.
A source applies its own limits to each read that reaches it, including downloads and policy
queries. A pin of more than `maxUnboundedRows` unnamed rows needs a larger budget.
A budget counts rows returned across a read boundary. It does not count rows the database
examines internally or bound the lifetime size of a subscription.

Each read has its own budget, so a query with several reads, a retry or a refresh can load more
rows in all.
