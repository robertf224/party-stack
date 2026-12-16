# Bounded windows

A live query normally asks the source for the first `offset + limit` rows. A locale sort
or computed filter can require reading every matching row before applying that limit.
Use `requireBoundedWindows` to reject these queries before loading their rows.
In this example, Task allows intentionally unlimited reads. AuditEvent also rejects
reads that reach the collection without a limit, unless they name primary keys.

```ts
const ontology = await createLiveOntology({
    ir,
    backend,
    requireBoundedWindows: { Task: true, AuditEvent: "all-reads" },
});
```

Views inherit the backend setting, including over RPC. A view can override its checks
for all types or for specific types. The backend still applies its own checks to the
requests it receives. For example, enable the [Foundry guard](../foundry-ontology/README.md#bounded-windows)
to prevent the adapter from scanning all matches when Foundry rejects an ordered read.

## What the collection requests

| Live query                                                     | `false`    | `true`     | `"all-reads"` |
| -------------------------------------------------------------- | ---------- | ---------- | ------------- |
| Limit, stored filter and lexical sort                          | its window | its window | its window    |
| Limit and a set of primary keys that fits the window           | those rows | those rows | those rows    |
| Limit with a locale sort, or a computed filter such as `upper` | every row  | **fails**  | **fails**     |
| Limit with `fn.where`, a computed sort or a custom comparator  | every row  | every row  | **fails**     |
| Limit with an inner join, grouping or `distinct`               | every row  | every row  | **fails**     |
| No limit and a filter that names primary keys                  | those rows | those rows | those rows    |
| No limit                                                       | every row  | every row  | **fails**     |

TanStack DB strips the limit before the collection sees some queries, including
`fn.where`, computed sorts and inner joins. With `true`, those reads look like ordinary
unlimited reads. Use `"all-reads"` to reject both.

The setting covers queries on `ontology.objects`. `cachedObjects` never reads the source, and
downloads and one-time `ontology.query` reads are not checked by the view.

## Errors

The query fails with a `BackendError` that names the property or function to change, never
the values compared. `NotImplemented` means the query has to change. Other queries on the
same type keep working, and the answer does not depend on what is cached.

`Unavailable` with `retryable: true` means you can retry. After a failed read or an
edit during the first load, TanStack DB can ask for every matching row. The strict
view checks for one row beyond the requested window and fails if it finds one.
The replica can ask for additional spare rows for edits. Each request has its own
bound, so a query with multiple reads can fetch more rows in total.

## Joined lists

A left join also needs rows tied with its last row on the first sort field. A strict
view rejects a tie group larger than the window. Choose a first sort field with few
ties. To grow a joined list, reopen it with the larger limit or query the joined rows
separately.

## Override the policy for one collection

Use `makeReplicatedCollection` to create a second collection over the same replica.
This example defines a scoped Effect for a collection that allows unlimited reads.

```ts
import { makeReplicatedCollection } from "@party-stack/ontology/tanstack";

const openTasks = makeReplicatedCollection<{ id: string }>({
    id: "every-task",
    replica: ontology.replica,
    objectType: "Task",
    getKey: (task) => task.id,
    requireBoundedWindows: false,
});
```
