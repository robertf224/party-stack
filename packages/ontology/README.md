# @party-stack/ontology

Live Party Stack ontology runtime: object collections, actions, attachments,
optimistic writes/outbox handling, backend integration, and installations.

The shared ontology definitions now live in `@party-stack/ontology-spec`.
This package re-exports the existing definitions and helpers, so existing imports
from `@party-stack/ontology`, `/utils`, `/values`, and `/json` remain supported.
Storage backends and tools that only need ontology descriptions can depend on
`ontology-spec` directly without importing the live runtime.

The `ontology` CLI still supports generation and pulling metadata from live
installations. Build-time generators live under `@party-stack/ontology-spec/generate`;
IR bootstrap and meta-model generation delegate to that package. Its standalone
`ontology-spec generate --no-live` command emits model definitions without a live
factory. See [ontology-spec](../ontology-spec/README.md) for the package boundary
and generation commands.

Backend bindings acquire a scoped native service through `open(context)`;
LiveOntology composes it with Replica and storage. TanStack collections express
demand and materialize views. Action replay and persisted object inspection use
local transactional data. The old collection-based backend/outbox executor has
been removed.

See [native actions and backend construction](../../specs/2026-10-19-effect-tables-replica/native-actions.md)
for action acceptance/confirmation, retries, ambiguous-outcome recovery and
attachment receipt ordering, and [migration status](../../specs/2026-10-19-effect-tables-replica/migration-status.md)
for the remaining integration work.

See [encrypted values](./encrypted-values.md) for explicit decryption, encrypted
local caching, authority key ownership, and Foundry response-identity limitations.

## Live ordered windows

Use the same TanStack live query for a growing list and a picker that shows
one page at a time. Install the [shared DB patch](../dependency-patches/README.md)
to get `.after()` and ordered window support.

```ts
import { Query, eq } from "@tanstack/db";

const asc = { direction: "asc", stringSort: "lexical", nulls: "last" } as const;
const tasks = new Query()
    .from({ task: ontology.objects.Task })
    .where(({ task }) => eq(task.done, false))
    .orderBy(({ task }) => task.name, asc)
    .orderBy(({ task }) => task.id, asc);

const first = tasks.limit(50);
const expanded = tasks.limit(100);
const next = tasks.after([last.name, last.id]).limit(50);
```

For an existing live collection, `await list.utils.setWindow({ offset: 0, limit: 100 })`
grows the same list. To show just the next 50 rows, use
`await list.utils.setWindow({ offset: 50, limit: 50 })`. The replica can reuse
the confirmed prefix in both cases. A cursor lets a deep page start at the
previous boundary without requesting the earlier rows.

The replica reuses a fresh, complete prefix for the same
filter, order and starting cursor. It requests the remaining rows plus headroom
for edits. A seek fully covered by a confirmed prefix can reuse it. Partial
overlaps start at the requested cursor. The adapter may still have to read
additional rows to answer an unsupported sort or filter.

Use one scalar value per order term. Put the primary key last and supply its
value from the last displayed row.
`.after([last.rank])` alone would skip every other row with that rank, so a live
query over an ontology collection rejects a cursor without the primary key. A
query without a cursor can omit the key because the replica breaks ties by
primary key.

Cursor values are strings, numbers, booleans, and `null` or `undefined` for a
missing value. Each must have its property's own type. Strings require lexical
order. Date and timestamp properties hold `Temporal.PlainDate` and
`Temporal.Instant` values, which a cursor does not support. Such a list can still be
ordered by time and grown through its limit, in bounded reads, and can seek past
rows that have no time. A present time in any form, including its ISO string, is
rejected.

Keep the filter, direction and missing-value placement unchanged between pages.
For a Next button, request one extra row, display the first 50 and use the
last displayed row for the next cursor. Wait for the live query to settle before
advancing. Cached rows shown during loading can have gaps. Release subscriptions
when switching queries.

A cursor denotes a position in a live order. If an edit changes an earlier
page's last row, derive the next cursor from the updated page. The replica
checks confirmed edits against the known boundary and verifies the proof again
before installing a suffix. If an edit moved a row across that boundary, it reads the
requested bound again. Edits elsewhere in the type do not.

Growing the window preserves the original confirmation time. The kept rows and the
new ones are read at different times, so a row that moves between them in the
meantime can be missing until a watch reports it or the window refreshes. When
the new rows come back short, the replica reads the whole requested window once
more to confirm the end of the list. Reaching the end
therefore costs one extra read of up to the limit plus headroom.

## Distinct property values

End a typed query with `.distinct(...)` for a one-time list of choices from a
string, number or boolean property on a named object type. Pass it to
`ontology.query`, include it in a batch, or select it inside a parent query.
It is not available after `.orderBy()` or `.offset()`, or on a `related(...)`
source. Use `.groupBy()` directly there.
It uses the same exact grouping as `groupBy` and `select`, with the predicate
applied before grouping. Use the generated `query` for your ontology.

```ts
import { eq } from "@party-stack/ontology/query";
import { query } from "./generated/query.js";

const statuses = query
    .from({ task: "Task" })
    .where(({ task }) => eq(task.done, false))
    .limit(50)
    .distinct(({ task }) => task.status);

const result = await ontology.query(statuses, { signal });
if (result.status === "exact") showOptions(result.values, result.complete);
else useAlternativeQuery(result.reason);
```

Values default to ascending order, with missing values represented by
`undefined` and placed last. Pass `{ direction: "desc", nulls: "first" }` as
the second argument of `.distinct()` to change the order. Use `.groupBy()`
for more complex ordering or offsets. Omit `.limit()` for all values.

A limit bounds the returned values. `complete` is true when no other value
exists, counting absent and `null` as one missing value. For example, `"A"`, an
absent value and `null` are complete at a limit of two. The query asks for two groups
past the limit to decide this, because those are separate groups to a source.
Providers may still need to aggregate the entire matching set.

For a standalone read, unsupported grouping and inexact answers return
`status: "unsupported"`. In a batch or a nested selection they reject the whole
query, so its type has only the exact result and needs no status check. Invalid
requests, authorization failures, cancellations and transport errors always
propagate.
