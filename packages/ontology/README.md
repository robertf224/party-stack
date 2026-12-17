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

`.distinct(key)` lists the different values of a string, number or boolean key
among a query's rows, like SQL's `SELECT DISTINCT`. Filter with `.where()`
before it and limit the values after it. It runs as one exact grouped query, so
it resolves to the same array of values on its own, in a record of queries and
selected in another query, including over a link. Use the generated `query` for
your ontology.

```ts
import { eq, related } from "@party-stack/ontology/query";
import { query } from "./generated/query.js";

const statuses = query
    .from({ task: "Task" })
    .where(({ task }) => eq(task.done, false))
    .distinct(({ task }) => task.status)
    .limit(51);

// values: (string | undefined)[]
const values = await ontology.query(statuses, { signal });
showOptions(values.slice(0, 50), { more: values.length > 50 });

const projects = query.from({ project: "Project" }).select(({ project }) => ({
    id: project.id,
    statuses: query.from({ task: related(project, "tasks") }).distinct(({ task }) => task.status),
}));
const both = await ontology.query({ statuses, projects }, { signal });
```

Values are ascending, with the missing value last. Pass
`{ direction: "desc", nulls: "first" }` as the second argument of `.distinct()`
to change the order. An absent value and `null` are one missing value,
`undefined`. A required key has no missing value, so its type has none.

`.limit(n)` returns at most `n` values. To learn whether there are more, ask for
one more than you show, as above. Without a limit the result holds every
value. The limit goes after `.distinct()`: `.limit()`, `.orderBy()` and
`.offset()` before it would apply to rows, so `.distinct()` isn't available
after them. Use `.groupBy()` for other orders, offsets or aggregates. The query
reads one group past its limit, because a source groups absent and `null`
separately. Providers may still aggregate every matching row.

The values are never partial. A source that can't group the query exactly fails
the read, alone, in a batch or nested. A source without native grouping fails
with `NotImplemented`. A provider that estimates or leaves out groups fails with
`InvalidResponse` and an issue whose code is `inexactAggregateIssue`, which
remains across RPC. Invalid requests, permission errors, cancellations and
transport errors reject as usual.

```ts
import { inexactAggregateIssue, type BackendError } from "@party-stack/ontology";

async function statusOptions(signal: AbortSignal) {
    try {
        return await ontology.query(statuses, { signal });
    } catch (error) {
        const { kind, issues } = error as Partial<BackendError>;
        if (kind === "NotImplemented" || issues?.some(({ code }) => code === inexactAggregateIssue))
            return localOptions();
        throw error;
    }
}
```

Distinct values group rows; they don't identify one. A unique lookup is a
different operation: a filter whose related row is fixed by a unique key can be
resolved first and applied as an equality, as Zero's scalar subqueries do.
`.distinct()` makes no uniqueness assumption, and any number of rows can share
a value.
