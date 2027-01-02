# @party-stack/ontology

Live Party Stack ontology runtime: typed queries, actions, attachments,
optimistic writes/outbox handling, backend integration, and installations.

The shared ontology definitions now live in `@party-stack/ontology-spec`.
This package re-exports the existing definitions and helpers, so existing imports
from `@party-stack/ontology`, `/utils`, `/values`, and `/json` remain supported.
Storage backends and tools that only need ontology descriptions can depend on
`ontology-spec` directly without importing the live runtime.

## Typed replicas

Start with a [typed schema](../ontology-spec/README.md#author-a-typed-definition) or
a pulled definition. Pass `ir` and a backend to `makeOntologyReplica` in an Effect
scope. Provide the application’s `Platform` layer around the scoped program.
For example, `program.pipe(Effect.scoped, Effect.provide(nodePlatform()))` keeps
SQLite open until all replica finalizers have finished. Import `nodePlatform`
from `@party-stack/node-runtime` for this example.

```ts
import { makeOntologyReplica } from "@party-stack/ontology";
import { queryBuilder } from "@party-stack/ontology/query";
import { Effect, Stream } from "effect";
import ir from "./ontology.js";

const tasks = queryBuilder<typeof ir.Type>().from({ t: "Task" });
const program = Effect.gen(function* () {
    const replica = yield* makeOntologyReplica({ ir, backend });
    const initial = yield* replica.query(tasks, { readFrom: "replica" });
    const id = yield* replica.actions.edit.enqueue(
        { task: "a", priority: "7" },
        { visibility: "optimistic" }
    );
    const pending = yield* replica.outbox.entries;
    const snapshot = yield* Stream.runHead(replica.liveQuery(tasks, { readFrom: "local" }));
    return { initial, id, pending, snapshot };
});
```

`actions.edit(parameters)` waits for confirmation. `actions.edit.enqueue(parameters)`
returns the local outbox ID once the intent is saved, including offline. Cancelling a
caller stops waiting and leaves saved intent in the outbox. A supplied idempotency
key should identify exactly one logical invocation. Read functions with
`yield* replica.functions.label({ priority: 7 })` when the definition declares one.

Use `replica.view` for the Promise and React API backed by that same replica.
`createOntologyReplica({ ir, backend, runtime })` opens the Promise view directly.
Its `.effect` property exposes Effect operations. Close it with `await view.cleanup()`.
`makeOntologyView` acquires a Promise view inside an Effect scope. For remote access,
`createOntologyServerClient` owns a shared transport. Select an `OntologyEndpoint` with
`createOntologyReplica({ client, ontology: "documents/42" })` and close its replicas
before closing the shared client.

`query` reads one result. The default finite read goes upstream. Use `readFrom: "replica"`
for local visibility with pull-through or `"local"` to read only available data. The
Effect `liveQuery` stream shares the Promise view's producer and delivers the latest
materialized snapshot. Slow consumers can skip intermediate snapshots. Use
`replica.replica.liveQuery` at the service level for ordered change batches.

## Queries across replicas

Bind a named query source to another open replica for this read. For example,
the device owns download choices and a workspace owns recordings.

```ts
import { definePin } from "@party-stack/ontology";
import { followPin } from "@party-stack/ontology-replica";
import { ensureContent, eq, exists, queryBuilder } from "@party-stack/ontology/query";

const choices = queryBuilder<Device>("device").from({ d: "Download" });
const selected = queryBuilder<Workspace>()
    .from({ t: "Track" })
    .where(({ t }) => exists(choices.where(({ d }) => eq(d.track, t.id))))
    .select(({ t }) => ({ id: t.id, audio: ensureContent(t.audio) }));

const view = workspace.liveQuery(selected, { sources: { device }, waitFor: "complete" });
const pin = definePin("music/audio", { query: selected });
const status = followPin(workspace.replica, pin, { device: device.replica });
```

Each reader enforces its own policy. Join keys can travel to the other reader
as filter values, so bind only sources the application may combine. Expressions
see the root context. Each replica advances independently. A complete view
requires coverage of every contributing read. It has no global revision.
Finite reads consult each source by default. Live cross-ontology reads use
replicas. Use `readFrom: "local"` for resident rows only, including grouping.
Single-source grouped queries default to a committed result. Concurrent
readers of the same document and inputs on one replica share a stream.
Each reader can wait for a different proof of completeness. A late reader
receives the current keyed groups, then changes. The resulting counts,
sums and other measures grant no coverage of the contributing rows.

An incremental authority tracks the contribution it must undo when an
object moves groups or disappears. For a plain count this is group
membership. A sum needs the old value, a distinct count needs occurrence
counts, and percentiles need an ordered index. The planner requests only
the columns read by those reductions and their filters. It discards other
fields even when the source returns entire objects.

For an exact, non-temporal grouped live query, `checkpoint: true` saves a
small confirmed answer on the device. Set `waitFor: "local"` to reuse it
immediately on a later live or finite read, including offline. A restored
answer has local completeness until a fresh server baseline arrives. A
replica retains up to 16 answers of 64 KiB each. A slot collision or a
larger answer means a miss. Treat this like other offline access and
rotate the replica's access revision when the caller's grants change.

To reflect local edits, select `readFrom: "replica"`. That acquires the matching
input rows and maintains aggregates on the device. A group limit bounds output
groups only. Each source's read limits still apply to the input rows.
Run `node bench/resultCoverage.ts 100000 64 7` to exercise 64 observers on
separate authority and client SQLite databases and compare every result
with an independent snapshot.

Consuming the Effect stream `status` maintains one named pin family. Its
`keys` map distinguishes pending, ready, missing and failed downloads.
Closing the scope pauses updates and preserves the installed selection.
Reopen it at startup. To uninstall, stop the stream and call
`workspace.replica.demand.pins.clear(pin.name)`. An existing automation
watching both choices and pin changes can call `reconcilePin` once per
invalidation instead. Use one writer for each family.

A joined pin selects an unwindowed target list with no external inputs.
Match the target primary key to a named source using positive `exists`
equalities. A finite `or` can combine equalities inside `exists` or combine
several `exists` predicates on the same source. Each branch must prove a
key match independently. The source filters must be independent of the
target context. Nested graph and attachment selections stay on the target.

By default one acquisition covers all distinct keys. When each root needs
to install independently, pass `{ readiness: "perRoot" }` as the fourth
argument to `followPin` or `reconcilePin`. The replica maintains one durable
record per root under the same name. Check `status.keys` and `status.errors`
by primary key. For example, select releases matching either the active
or desired version of each installed app. Updating the local active version
after successful verification releases the old package. A stalled download
only delays the app waiting for it.

## Streamed functions

Use `s.stream(s.string())` as the return type of a function signature. A handler
can implement it with an async generator or an Effect `Stream`. The SDK starts
one invocation per consumer. Reading a stream a second time starts a new call.

```ts
const tokens = replica.effect.functions.answer({ prompt }); // Stream.Stream<string, BackendError>
yield * Stream.runForEach(tokens, (token) => Effect.sync(() => append(token)));
```

```ts
for await (const token of replica.functions.answer({ prompt }, { signal })) {
    append(token);
}
```

Breaking out of the loop, interrupting the Effect or closing the replica releases
the producer. A failure preserves the prefix already delivered and ends the call.
Use a live query over stored objects if a consumer needs to resume after reconnecting.
Pass attachment handles as inputs to streams. Uploading inline files is supported
on single-result calls only.

## Pull, build and deploy

`ontology pull` writes `src/ontology/ontology.ts` as IR and
`src/ontology/generated/types.ts` as companion declarations. Use `--include-ids`
when retaining provider IDs is appropriate for your repository and needed for
future renames. Pull omits them by default. A pull-only configuration remains a
valid default target. A named target in `src/ontology/config.ts` can provide
`pull`, `deploy` or both. Project configuration and module authoring files are
trusted local code.

```ts
import { localTarget } from "@party-stack/ontology/module/node";
import type { OntologyConfig } from "@party-stack/ontology";

export default {
    targets: {
        local: localTarget({ owner: "demo", namespace: "tasks", dataDirectory: "./data" }),
    },
} satisfies OntologyConfig;
```

Default-export a module from `src/ontology/module.ts`, for example
`export default { ontology }` with the definition imported from `./ontology.js`.
For a module with bundled JavaScript, the local target must opt in to a loader.
Only use `loadTrustedJavaScript` for code you trust with all Node process privileges.

```sh
ontology build --out v1.json
ontology deploy --release v1.json --target local
# Edit the ontology, then generate an editable draft in a new directory.
ontology migrate generate --from v1.json --outDir src/ontology/migrations/v2
# Review index.ts and add its default export to the module's migrations array.
ontology build --out v2.json
ontology deploy --release v2.json --target local
```

Generated migrations retain both definitions. Replace every `review(...)` with
an explicit decision before building. Existing directories and different releases
are never overwritten. The default build path is `.ontology/<release-id>.json`.
Pass `--expect <release-id>` to verify a bundle against a trusted ID before loading
the target configuration. Local deployment updates a SQLite-backed namespace.
The command exits after installation. Start serving separately.

For a [hosted application](../ontology-host/README.md), default-export the
application assembled with `provide` and bind it to an authenticated host.
The [registry and installer](../ontology-host/README.md#publish-and-install-a-release)
authenticate independently. The `publication` policy decides who can store a
release. The `installation` policy decides who can review and deploy it.
Supply an Effect that obtains a fresh credential for each command. Keep
credentials out of the release and command line.

```ts
import { localTarget } from "@party-stack/ontology/module/node";
import { installation, publication, readCredential } from "./installer.js";

export default {
    targets: {
        books: localTarget({
            deployment: "books",
            dataDirectory: "./data",
            host: { publication, installation },
            credential: readCredential,
        }),
    },
};
```

The first build writes `ontology.lock` in the working directory. Commit this file.
A normal rebuild verifies the supplied dependencies against it. The CLI
checks semantic ranges and pins the actual choices, including transitive
imports. It does not fetch modules from a registry.

```sh
ontology build --frozen-lockfile --out books.json
ontology plan --release books.json --target books
# Inspect the plan and supply its review digest.
ontology deploy --release books.json --target books --review "$REVIEW_DIGEST"
```

`plan` first calls the registry's `publish` action with the expected digest
and an encoded graph attachment of at most 64 MiB. It then requests a plan
for the published ID. Publication persists even if the installer denies the
plan. `deploy` uses the published ID without uploading again. It rechecks
the reviewer, target generation, release and grants. If any have changed,
review a new plan. Both commands use the same typed SDK as an installer UI.
The CLI discards its in-memory replicas and outboxes after each command.

```ts
import { makeOntologyReplica } from "@party-stack/ontology";
import { hostingOntology, registryOntology } from "@party-stack/ontology-host";
import { encodeGraph } from "@party-stack/ontology/module";
import { Effect } from "effect";

const install = Effect.gen(function* () {
    const registry = yield* makeOntologyReplica<typeof registryOntology.Type>({
        ir: registryOntology,
        client: registryClient,
    });
    const { result: release } = yield* registry.actions.publish({
        release: graph.id,
        graph: new Blob([encodeGraph(graph)], { type: "application/json" }),
    });
    const installer = yield* makeOntologyReplica<typeof hostingOntology.Type>({
        ir: hostingOntology,
        client, // Authenticated client for the hosting ontology.
    });
    const target = { name: "books", release };
    const { plan, review } = yield* installer.functions.plan(target);
    if (yield* confirmPlan(plan)) {
        yield* installer.actions.deploy({ ...target, review });
    }
}).pipe(Effect.scoped);
```

Use `--update-lockfile` after intentionally changing a dependency or to start
a locked deployment with a single module. Removing the last dependency also
requires an update. A module with unresolved imports can be packaged separately,
but needs `provide` before installing it locally. The host installs each partition lazily.
Keep the artifact private because it contains implementations and internal definitions.

See the [module guide](../ontology-backend/MODULES.md) for projections, previews,
host imports, guards and online upgrades. Pass the installed manifest as
`onDefinitionChange: { migrate: release.manifest }` to upgrade an offline replica.
The [Tasks test](src/module.test.ts) closes a SQLite replica while offline, migrates
a pending edit, reconnects and checks the data again after reopening the file.

### Review outbound access

Install one `egressAccessModule` per tenant and destination. The platform must
already allow the destination. The supplied reviewers are authenticated user IDs.

```ts
import { build, egressAuthority, egressAccessModule, provide } from "@party-stack/ontology/module";

const { access } = provide(egressAccessModule, {
    destination: egressAuthority("https://reports.example/reports"),
    reviewers: ["reviewer"],
});
const release = build(access);
```

A signed-in user applies `request` with no parameters. Their user ID becomes the key
of a pending `EgressRequest`. A reviewer can call `approve({ recipient })`. The reviewer
sees the recipient and approval state. Only the recipient sees the resulting `access`
property and can use that handle. A reviewer cannot approve their own request.
`revoke({ recipient })` deletes the request and invalidates the issued handle.
A new approval requires a new request. Updating the reviewer list changes the
ontology policy, so include a migration when updating an existing deployment.

Keep the grant on its source object. An installer can [bind an account by key](../ontology-host/README.md#selecting-a-reviewed-account)
with `getObject(access, "EgressRequest", id).access`. When the account depends on a user's choice, supply the
selected handle as an instance input. The host rechecks the original user's access to the
source. This module grants use within one tenant and has no delegation action.

Build-time generators live under `@party-stack/ontology-spec/generate`. The
standalone `ontology-spec generate --no-live` command emits models without a live
factory. After building the SDK, run `node bench/authoring.ts 500 25` from this
package to check typed authoring and a generated definition with 500 object types.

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

For expensive local views, `{ readFrom: "local", checkpoint: true }` also
saves supported grouping and correlation operators. A reopened view reads
the retained groups or parent keys and replays changed input identities
from the same storage revision. A reset, a changed binding or a gap in the
128-revision input log requires a fresh scan. Up to eight operator views
share this log per replica. Their storage depends on input size and changes
add writes, so leave checkpoints off for short-lived views. A checkpoint
does not pin source rows or prove upstream coverage.

After building the SDK, run
`node ../ontology-replica/scripts/correlations.mjs 100000 5 exists` here.
The script changes one task per revision, asserts the exact page against
fresh execution, and measures query computation separately from initial
loading, persistence, transport and rendering. Use `nested` instead of
`exists` to exercise a projected list of related tasks.
