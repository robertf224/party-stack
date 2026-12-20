# @party-stack/ontology

Live Party Stack ontology runtime: typed queries, actions, attachments,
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

`OntologyReplica<Definition>` is the typed SDK for a replica. Open one with
`createOntologyReplica({ ir, backend })` or `makeOntologyReplica` in an Effect scope.
For remote access, `createOntologyServerClient` owns a shared transport.
`createOntologyReplica({ client, ontology: "documents/42" })` selects an
`OntologyEndpoint` on that transport and opens a local replica. Close replicas
with `await ontology.cleanup()` before closing the shared client.

Use `ontology.query` for
one result and `ontology.liveQuery` for a maintained snapshot. Both accept
typed queries and raw query documents. The replica itself produces changes,
so a consumer can maintain its own result without diffing arrays.

### Transaction reads

Inside an SDK action or function use `tx.get("Task", id)` for a whole object
by primary key, or pass the same generated query to `tx.query`.

```ts
const open = await tx.query(
    query
        .from({ task: "Task" })
        .where(({ task }) => eq(task.status, "Open"))
        .select(({ task }) => ({ id: task.id }))
);
```

Import `eq` from `@party-stack/ontology/query`. Reads run in the current
transaction and see its earlier writes. They use the transaction's available
rows, with no remote demand or background subscriptions. Each SDK call finishes
before the next starts in that transaction. Await writes before returning.
Use the enclosing ontology for pull-through queries outside the handler.

See [read limits](./read-limits.md) for how many rows a live query may load when its source
cannot sort, filter or limit it.

See [native actions and backend construction](../../specs/2026-10-19-effect-tables-replica/native-actions.md)
for action acceptance/confirmation, retries, ambiguous-outcome recovery and
attachment receipt ordering, and [migration status](../../specs/2026-10-19-effect-tables-replica/migration-status.md)
for the remaining integration work.

See [encrypted values](./encrypted-values.md) for explicit decryption, encrypted
local caching, authority key ownership, and Foundry response-identity limitations.

### Benchmarking a field survey

After building the SDK, run `node bench/fieldSurvey.ts 3000 110 42 20` here.
Arguments are rows per survey type, properties per row, seed, and simulated
round-trip latency in milliseconds. Use `BENCH_PROFILE=1` to show SQLite statement
counts and timings per phase. The script opens a file-backed SQLite replica
and a memory child. It checks page order against an independent sort, grows a
101-row list, filters by prefix, and opens a 100-row map window on three types.
Attachment references share a pool of generated PNGs. Lists must fetch no image
bytes, and opening a cached image again must make no upstream request.

The source is a separate indexed SQLite database on disk. It stores full synthetic
rows in batches. The independent oracle keeps only sort keys and row numbers.
The 100,000-row setting stores over 2.7 GB of generated data across three types
at 110 properties. Allow additional disk space for indexes and the write-ahead log.
Use `BENCH_EXPLAIN=1` to print plans for slow ordered queries. The JSON report
counts source statements, decoded rows, returned rows, attachment transfers and
device statements separately. The harness prepares statements individually, as
a mobile bridge would. Timings include both replicas and simulated round trips.
Setup, screen rendering and image decoding are excluded.

### Generating and replaying data

Use [`@party-stack/ontology-seed`](../ontology-seed/README.md) for
schema-checked demo data and synthetic definitions. The
[task manager](../../apps/salesforce-task-manager/README.md#replay-board-interactions-offline)
reuses one recipe for a database benchmark and a browser replay.

A local live query may maintain equality-based `exists` and `not(exists(...))`
conditions by counting matching rows per join key. A title edit can leave
the count unchanged. Closing a project's last open task changes membership
and may bring another project into the page. The local plan reads resident
candidates before applying the window. Explicit join-direction hints and
pull-through reads keep using the general planner to preserve bounded demand.

After building the SDK, run
`node ../ontology-replica/scripts/correlations.mjs 100000 5 exists` here.
The script changes one task per revision, asserts the exact page against
fresh execution, and measures query computation separately from initial
loading, persistence, transport and rendering. Use `nested` instead of
`exists` to exercise a projected list of related tasks.
