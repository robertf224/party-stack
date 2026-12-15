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

## Live ordered pages

Use `ontology.page` for a picker that shows one live page at a time. For a
list that keeps earlier rows visible as it grows, use TanStack's
`useLiveInfiniteQuery` or [related lists](https://partystack.dev/docs/queries#related-lists)
with `useListFragment`.

Preparing a page checks whether the live collection can serve the exact filter
and order. If it returns `undefined`, no subscription was opened. The caller
can choose a different query. This check bounds the requested window. Providers
may scan more rows to satisfy the request. For local-only reads, use `cachedObjects`.

```ts
import { eq, IR } from "@tanstack/db";
import type { OrderedPageCursor } from "@party-stack/ontology";

let stop: (() => void) | undefined;
function openPage(after?: OrderedPageCursor) {
    stop?.();
    const page = ontology.page({
        objectType: "Task",
        orderBy: "name",
        where: eq(new IR.PropRef<boolean>(["done"]), false),
        limit: 50,
        after,
    });
    if (!page) return useAlternativeQuery();
    stop = page.subscribe({
        next(page) {
            renderRows(page.rows, page.settled);
            setShowMore(page.next ? () => openPage(page.next) : undefined);
        },
        error: showError,
    });
}
openPage();
onClose(() => stop?.());
```

Each subscription emits cached rows while loading, then reports `settled: true`
when the source resolves. Offline readers can show provisional rows immediately.
Provisional rows can have gaps, so `next` is available only after settlement.
A local edit that moves the page past its known boundary can trigger another
bounded read. Keep rendering provisional rows while waiting for the new cursor.
Use `current()` to inspect the in-memory page without starting a read. This
snapshot always has `settled: false`. Unsubscribe or pass an `AbortSignal` as
`signal` to `subscribe` when changing filters or leaving the view.

The order is ascending, with missing values last and the primary key breaking
ties. Omitting `orderBy` orders by primary key alone. The subscription requests
one extra row to detect a following page. The replica may reserve a few more
rows for edits. A cursor records the last visible row's position. Reuse it only
with the same filter and order. Pages are live, so a change to an earlier
boundary can require reopening the following page with the new cursor.

## Distinct property values

End a typed query with `.distinct(...)` for a one-time list of choices from a
string, number or boolean property. Run it on its own with `ontology.query`.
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
for more complex ordering or offsets. Omit `.limit()` for all groups. A
limit bounds the returned choices and uses one extra group to determine
completeness. Providers may still need to aggregate the entire matching set.

Unsupported grouping and inexact provider answers return `status: "unsupported"`.
The helper never substitutes sampled objects for an exact result. Authentication,
permission, cancellation and transport errors propagate to the caller.
