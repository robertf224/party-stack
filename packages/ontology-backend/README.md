# @party-stack/ontology-backend

Effect-native backend contracts, normalized errors and authoritative execution.
Adapters depend on this package for subset snapshots, action receipts, validation,
attachment/decrypt capabilities and optional journal/watch interfaces.

`/actions` owns portable IR action execution and parameter defaults. `executeAction`
reads and writes only its supplied transaction; callers own commit/rollback and
journaling. Replica replay and authoritative execution share it. Native custom
mutators receive an `ActionTransaction` with point/subset reads, writes and finite
QueryDocument execution. The `ontology` package separately adapts Promise/TanStack
mutators into this Effect-native contract.

`/subset` lowers object-bound spec subsets to provider/storage candidates. Replica
demand uses spec expressions; physical scans remain below that public boundary.
Exactness is required: unsupported demand computations return NotImplemented.

## Native adapter and operation identity

An adapter's scoped open(context) returns one OntologyBackendService. Validation,
attachment IO and other capabilities live on that service, not parallel Promise
hooks on the adapter. Scope owns cleanup. Source signatures use Effect.Effect and
Stream.Stream directly; there are no Run/Events aliases.

The execution hook is applyAction(ActionRequest), also named ApplyAction on RPC.
The caller's idempotencyKey is the stable ActionRequest.id. The returned receipt's
operationId identifies that same submission across retries. It is not the action
type's name. providerOperationId is optional upstream metadata, such as Foundry's
own execution identifier, and is not used for local retry identity or settlement.

```ts
interface ActionReceipt {
    operationId: string;
    providerOperationId?: string;
    outcome: "committed";
    cursor?: string;
    // Read-back targets and attachment ID mappings are additional receipt fields.
}
```

Action uploads contain only locally staged bytes. Reusing an existing remote handle
does not cause a download/re-upload. Provider applyAction owns its upload/encoding
pipeline and returns canonical ID mappings with the successful receipt. Those
mappings are not installed ahead of the receipt. Explicit eager staging uses the
native attachments.stage capability, where available.

`query(document, { inputs })` executes a projection. `query(subset)` reads a keyed snapshot
for replication. `watch(document)` acquires a watch. The adapter planner can choose different
execution and watch fragments for the same query. `changes.pull` reads the journal for the
covered types and `changes.watch` acquires its wake-up feed.

An owned binding with a row policy can instead advertise `changes.mode === "projection"`.
Start without a cursor for the current authorized rows. Apply the whole response and
store its opaque cursor together. Pull again with that cursor for coalesced puts and
deletes. A hidden field edit does not advance the cursor. A lost grant can delete
a row even if the row itself never changed. On `HistoryExpired`, **replace** the view
from an empty baseline. For large views, use a narrower selected subscription.
A consumer counting transitions can require a journal with
`queryChanges(feed, document, { requireHistory: true })`.
Both watch acquisitions are scoped Effects: they return only after the feed is
registered and buffering, even if the returned stream stays quiet indefinitely.
Closing the acquisition Scope releases the subscription.

```ts
import { objectDocument } from "@party-stack/ontology-backend/query";
import { Effect } from "effect";
import type { OntologyBackendService } from "@party-stack/ontology-backend";
import type { ObjectSubset } from "@party-stack/ontology-spec/query/ir";

// Runs in the caller's Scope, which owns the subscription.
export const readAndWatch = Effect.fn("App.readAndWatch")(function* (
    backend: OntologyBackendService,
    subset: ObjectSubset
) {
    // undefined means this subset needs polling.
    const acquire = backend.watch?.(objectDocument(subset));
    if (!acquire) return;
    const changes = yield* acquire;
    const snapshot = yield* backend.query(subset);
    // Process the snapshot, then consume changes to refresh it.
    return { snapshot, changes };
});
```

Changes between acquisition and snapshot consumption remain observable. Merely
returning a lazy `Stream.fromPubSub` inside `Effect.succeed` does not establish this
guarantee: acquire its subscription first. Parent acceptance is a separate replica
handoff operation; an ordinary action receipt reports authoritative commitment.
A native `subscribe(document)` maintains a selection of full objects in one ordered
stream. The replica owns its demand, receipt interests and generation. Applications
use `ontology.liveQuery(query)` for derived results, including projections and groups.

## Cheap change checks

If the provider exposes a dataset version or ETag, return a check for each document the token
covers. Create one per authorized dataset when opening the adapter.

```ts
const tasks =
    yield *
    makeQueryCheck({
        intervalMs: 10_000,
        version: readTaskDatasetETag, // Effect<string | undefined, BackendError>
    });
return makeOntologyBackend({
    ...provider,
    check: (document) => (objectRead(document)?.subset.from.source.objectType === "Task" ? tasks : undefined),
    refresh: () => ({ maxCoverageAgeMs: 60_000 }),
});
```

The initial sample precedes the read. Active readers share samples and hold independent baselines.
A different or missing token, timeout or transient failure triggers a reread. An authorization
failure stops the observation. Unchanged tokens suppress ordinary polls until the age limit.
Explicit polling settings and forced refreshes take precedence. A check gives no replay cursor or
proof of coverage. The server exposes this as a Watch stream, keeping the token on the server.

## Failures and validation

`BackendError` is a Schema.TaggedError with a `kind` discriminator. Operation failures
include Unauthenticated, Forbidden, NotFound, ValidationFailed, Conflict,
NotImplemented, RateLimited, Unavailable and Internal. Recovery failures separately
identify HistoryExpired, SessionExpired, SessionReplaced, ViewReplaced, ResultExpired,
SourceMismatch and SchemaMismatch. Source/schema changes require explicit reset or
migration; a transient transport reconnect does not replace the runtime or outbox.

`retryable` controls automatic retry scheduling. `actionOutcome` separately says
`not-committed` or `unknown`: a rejected/throttled write can retry safely, while a lost
reply may have committed. Missing outcome on Unavailable/Internal is conservative.
An earlier unknown outcome remains unknown after a later rejected retry. A durable
receipt is saved before local mappings/read-back, so recovery never redispatches an
already successful write merely because local reconciliation failed.

`validateAction(name, parameters, {knownParameters?})` returns an Effect containing
the portable certain/uncertain report. `knownParameters` selects draft validation;
invalid input is a report, while provider/authentication failures use the error
channel. Authoritative apply raises ValidationFailed with structured field issues.
Schema-valid input is not proof that arbitrary mutator business logic will succeed:
the owned backend reports uncertainty rather than executing the mutator for preflight.

Issues carry a path, optional constraint code and input/reference/custom classification.
Servers select disclosure separately. Provider diagnostics are redacted; credential
plaintext is unwrapped only at SDK boundaries. Redacted prevents accidental printing,
not unauthorized access by trusted code or encryption at rest.

## Owned execution and retention

`makeOwnedBackend` commits object changes, action receipts and journal entries in one
ontology-storage transaction. Trusted library integrations can use `storage.read` /
`storage.transaction` to share that journaling implementation; application operations
normally remain actions.

Configuration:

```ts
import { makeOwnedBackend } from "@party-stack/ontology-backend/owned";
import { Runtime } from "@party-stack/runtime";
import { Effect } from "effect";
import type { OwnedBackendOptions } from "@party-stack/ontology-backend/owned";

// Requires Scope: the backend's maintenance sweep runs in it.
export const openOwnedBackend = Effect.fn("App.openOwnedBackend")(function* (
    options: Pick<OwnedBackendOptions, "namespace" | "ir" | "mutators">
) {
    const { namespace, ir, mutators } = options;
    const runtime = yield* Runtime;
    const backend = yield* makeOwnedBackend({
        namespace,
        ir,
        mutators,
        resultRetentionMs: 7 * 24 * 60 * 60 * 1_000,
        history: { maxCommits: 10_000, maxAgeMs: 24 * 60 * 60 * 1_000 },
        maintenance: { intervalMs: 60_000 },
    });
    yield* runtime.scheduler.start;
    return backend;
});
```

Result retention is measured from completion, independent of journal retention and
replication delivery expiry. Infinity is supported for results and journal bounds;
retaining an audit history intentionally consumes storage. Bounded indexed
`maintenance` expires results, journal history and retained delivery bookkeeping.
Acquire a backend in an Effect Scope. A runtime host installs its backends first,
then starts the shared scheduler. One deadline per backend covers receipts, the
journal, delivery bookkeeping and orphan attachment bytes.

The runtime supplies Tables, attachment bytes, namespace, keyring and scheduler.
For recovery of interrupted byte IO, supply `ownerLiveness` only when the host
can distinguish a dead process from another active owner of the same store.
GC persists the time of installation or the last successful pass in Tables so
reopening a backend cannot keep pushing its deadline forward. A late wake runs
one pass. Interrupted collection can repeat. Every owned backend registers a source.
For a one-off migration or a test, leave the dedicated runtime's scheduler unstarted
and call `backend.collectGarbage()` directly. Manual collection also works alongside
scheduled collection and leaves the next deadline unchanged.

To migrate a host that owns its storage, provide the existing Tables and byte
service to `Runtime.make`. Pass an existing authoritative blob store as `blobs`
when opening the backend. This keeps the same metadata, roots and recovery
policy. The SDK mutator adapter uses the same runtime.

Pending outbox work is not expired by result cleanup.

Idempotency is finite when result retention is finite. Reusing an operation ID after
its result has expired may execute it again. Advertising/versioning a remote retry
window is deferred; `supportsIdempotency` does not promise eternal receipt retention.

Intermediate replicas additionally track client sessions for ordered submissions,
acknowledgments and delivered state. This is not owned-backend action bookkeeping.
Acknowledgment removes submission fingerprints; expiry removes session/delivery
records, not accepted unresolved actions. Replica clientSessions limits are configurable admission bounds,
not a limit on stateless readers. SharedWorker hosts use a shorter ten-minute lease.

Journal expiry raises HistoryExpired. A replica rebuilds retained/active demand from
coordinated snapshots, atomically installs base/cursor, preserves its local outbox
and replays optimistic work. Expired parent sessions establish a new identity while
preserving queued work; an unresolved accepted result becomes blocked with an unknown outcome rather than
being submitted again silently.

## Seeded workloads

`seedOntology` compiles a description against an existing Ontology. It generates
rows in memory without connecting to a provider or changing a store. You can
generate row 900,000 directly, split the same workload across workers or replay
one seed while changing an unrelated field. Keep the version, seed, description
and schema revision with a failing test.

```ts
import { seedOntology, type SeedDescription } from "@party-stack/ontology-backend/testing";

const description = {
    version: 1,
    seed: 42,
    objects: {
        Project: { count: 1_000, properties: { owner: { kind: "name" } } },
        Task: {
            count: 100_000,
            properties: {
                title: { kind: "text", template: "Task {key}" },
                projectId: { kind: "reference", target: "Project", hot: { count: 10, probability: 0.8 } },
                rank: { kind: "integer", min: 0, max: 9 },
                status: { kind: "choice", values: ["new", "new", "closed"] },
                createdAt: { kind: "timestamp", startMs: 1735689600000, stepMs: 1000 },
            },
        },
    },
} satisfies SeedDescription;

const data = seedOntology(ir, description);
const task = data.row("Task", 41); // zero-based
const projectId = data.key("Project", 0);
const page = [...data.rows("Task", 500, 600)]; // end is exclusive
```

Integer and unconstrained string keys are automatic. Top-level link keys and
object references target generated keys. One-to-one links need enough target
rows. A hot draw chooses among the first N keys, otherwise among all keys.
Choices sample with replacement. Names and fictional phone numbers can repeat.
`text` expands `{index}` and `{key}`. For variable-width payloads use
`{ kind: "paragraph", minLength: 40, maxLength: 8000 }` (UTF-16 code units).
`{ kind: "attachment", mediaType: "image/png", poolSize: 8 }` generates handles
into a shared pool. Omit the pool size for unique handles per row. The caller
provides the bytes independently, so a list test can detect accidental downloads.
Unspecified optional fields are absent
except when a reference target is populated. Required scalar fields get
deterministic defaults. Lists and maps start empty. Unsupported required
fields such as encrypted values, and attachments without a generator, reject the plan. Generated rows
are checked against the definition. Writing them through fixture storage bypasses
application actions, so use this only with isolated test stores.

The exported `SeedDescription` Effect schema accepts data only. A tool or model
can propose a description without generating executable code. Apply your own
workload size limits before iterating a description from an untrusted source.

The repository includes two replay commands after building the packages.

- From the root, `node packages/ontology/bench/seededQueries.ts 1 5 42` reads a single
  row on a large synthetic definition with and without query parameters.
- From `apps/salesforce-task-manager`, `vpx scripts/benchTasks.ts 100000 42 5 memory`
  measures the board against a seeded owned backend. Use `sqlite` for a temporary
  database. The script checks both row order and subscription membership.
