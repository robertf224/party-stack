# @party-stack/ontology-backend

Effect-native backend contracts, normalized errors and authoritative execution.
Adapters depend on this package for subset snapshots, action receipts, validation,
attachment/decrypt capabilities and optional journal/watch interfaces.

`/actions` owns portable IR action execution and parameter defaults. `executeAction`
reads and writes only its supplied transaction; callers own commit/rollback and
journaling. Replica replay and authoritative execution share it. Native custom
mutators receive an `ActionTransaction` with point/subset reads, writes and finite
QueryDocument execution. The `ontology` package adapts SDK
mutators into this Effect-native contract. TanStack DB support lives in the optional
`@party-stack/ontology-tanstack-db` adapter.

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

`execute(document, { inputs })` returns `{ data, coverage? }`. A projection,
a complete object read and an aggregate use the same operation. An ordinary
read consumes `data`. A replica requests `coverage: true` for one object
selection and consumes the ordered keys and completeness evidence alongside
the data. An incomplete read cannot prove absence. `readObjects` handles the
conversion for callers that need keyed rows.

The adapter planner can choose different execution and watch fragments for the
same query. Every `changes` provider declares its
mode. With `mode: "journal"`, `changes.pull({ cursor })` replays ordered commits for
the covered types. In an owned backend this reads the same journal that the write
transaction appends to. A cursor older than the retention floor yields `HistoryExpired`.
`changes.watch` supplies wake-up hints. A reconnecting reader resumes with `pull`.

`backend.supports(document)` exposes the same local decision the adapter
planner uses, including its optional structural cache. In-process layers can
forward an exact fragment to the child’s authorized `execute`. A candidate
scan still needs the residual evaluator, and an unsupported document may be
split into independent roots. Physical reads still check the request and
budgets. An adapter can decline a fragment synchronously
before I/O. Once it starts the read, errors propagate to the caller.

`capabilityKey(document)` optionally identifies equivalent answers to
`supports`. Return the same key only if execution and watch support agree
for both documents. For example, include the relevant pattern shape when
a provider accepts only prefix matches. Omit the hook if a safe equivalence
is difficult to prove. It never caches data or authorization decisions.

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
import { objectDocument, readObjects } from "@party-stack/ontology-backend/query";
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
    const snapshot = yield* readObjects(backend, subset);
    // Process the snapshot, then consume changes to refresh it.
    return { snapshot, changes };
});
```

Changes between acquisition and snapshot consumption remain observable. Merely
returning a lazy `Stream.fromPubSub` inside `Effect.succeed` does not establish this
guarantee: acquire its subscription first. Parent acceptance is a separate replica
handoff operation; an ordinary action receipt reports authoritative commitment.

## Request capacity and outbox dependencies

`makeOntologyBackend({ maxConcurrentRequests: 6, ... })` limits finite requests
across the callers of that backend. The default is six. Queries, actions,
functions, validation, parameter resolution, journal pulls and version checks
share slots. An open subscription does not hold one. Backends on the same
transport can pass the same `requestBudget(6)` as `requestBudget` instead.

An adapter can certify all the objects an idempotent action reads and writes.
For example, a move that reads a destination project and updates a task can
declare this on its action binding.

```ts
const access = {
    reads: [{ objectType: "Project", key: inputPath("destination") }],
    writes: [{ objectType: "Task", key: inputPath("task") }],
};
```

`key` is a deterministic expression over parameters. A list reserves each
key. Omit `key` for the whole type, including the possibility of a new row.
Include reads for policies, validation and side effects. Leave `access` unset
if the target has any additional ordering constraints you cannot represent.
The owned backend derives it for supported declarative actions. A speculative
implementation alone cannot certify remote behavior.

## Live queries

A database can maintain a result without participating in replication. Supply
`liveQuery(document, settings)` to `makeOntologyBackend`. Return a scoped stream of
`LiveQueryBatch` updates for a supported document, or return `undefined` before
opening a stream to let the planner handle it. The provider receives the validated
document, bound inputs and the applicable limits from its local planner. RPC requests
do not carry the caller's budget.
An error after acquisition ends that attempt. If a provider ends the stream
without a caller cancellation, the planner reports a retryable `Unavailable`,
including when the caller is still waiting for a complete first result.

```ts
import { liveQuery, materializeQuery } from "@party-stack/ontology-backend/query";

// A headless consumer receives changes. A UI can request snapshots.
const changes = liveQuery(backend, ir, document, { inputs, waitFor: "complete" });
const snapshots = materializeQuery(changes);
```

The first batch resets the view. Each root either replaces its whole value or
supplies removals and ordered row placements. Row keys survive projections that
omit the primary key. Multiple roots advance together. When the requested first
proof arrives after earlier updates, the consumer gets one reset containing all
the rows through that point. Subsequent batches flow through unchanged. A result
revision is local to the stream and cannot resume a journal.

The planner first tries a native stream for the complete document. Otherwise
it registers all necessary watches, checks or polling before the first read.
One invalidation re-evaluates the whole document. Only changed roots are sent.
A client of an RPC endpoint opens one `LiveQuery` stream and the server plans it.

A replica can instead ask `backend.liveQuery(document, { delivery: { resume } })`
to retain complete objects at a resumable position. This mode returns a scoped
`DeliverySubscription` with frames and an acknowledgment. The binding exposes
`liveQuery.acknowledge.committed` for a retained view that can be acknowledged
after a reconnect. A session can supply `delivery.client` to combine domain rows,
predictions and authorized system state. Its acknowledgments use the speculative
channel. `liveQueryHandler` implements both overloads. Applications use
`ontology.liveQuery(query)` and leave session identity, generation, action
interest and acknowledgment to the replica.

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

For ephemeral presence, `history: { maxCommits: 0 }` selects query and watch
without a replay journal. The store never opens native capture in this mode.
When replay is enabled a driver can decline capture at initial creation by returning
`undefined`. The owned backend then uses its portable transactional journal.
The instance keeps its original mode and log identity on every reopen.
The backend does not claim resumable delivery or provide a replication cursor.
The [host](../ontology-host/README.md) selects it for `owned(module, { storage: memory() })`.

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

## Linked reads under a policy

Suppose a policy grants projects where the viewer is an admin, plus the
issues linked to those projects. The app asks for the five highest ranked
issues on each of its visible projects. In one owned read snapshot, the
first scan applies the admin filter and the app's project filter. Those
project keys prove access to the linked issues. The executor can then read
the issues in batches and use a grouped window when storage supports it.
The policy still controls which fields leave the backend.

When the app asks only for issues, the policy can still supply the path
through projects. A page or key lookup can become an `EXISTS` check on
the parent. The shared join planner can start with a small set of projects,
check the project of a named issue, or test ordered batches of issues until
the page fills. It counts offsets and limits over authorized matches.
A full listing can start from the policy's project selection directly.

This works for a single unwindowed grant path through the parent primary
key and a visible foreign key, expressed as either a link or an equality.
The policy must grant fixed sets of fields. A second project grant might
reveal a project without granting its issues. A limit in the policy might
exclude the very issue the app asks for. In these cases the executor
evaluates the grants separately. Proofs never cross snapshots or apply
to independent calls to a remote provider.

## Sharing a live result

On an owned authority, equivalent live reads can share one write listener,
snapshot and incremental plan. A borrower gets its own cursor and a copy of
the output. A slow reader resumes from a current keyed snapshot if it missed
a patch. A late reader processes pending writes before seeing its first frame.
The last reader to leave releases the plan.

Sharing requires the same document, inputs, specialized read grants and
public schema. A query using `user()`, a directory membership check, or an
account-dependent filter keeps its own plan. An unconditional grant on a
public catalog can still share when a separate type uses private grants.
Each stream checks its own access before delivery. Remote reads, transaction
snapshots, temporal live queries and replication cursors stay separate.

## Authorized changes

An owned backend can serve a projected feed. It compares the caller's
previous membership with their current grants in a single read of the
committed state. The checkpoint stores row identities and digests. The
caller only receives authorized puts, deletes and an opaque cursor.
A cursor is bound to the principal, definition, policy and source. A
missing, inconsistent or expired checkpoint requires a fresh snapshot.

For example, an admin who loses a project must also lose issues granted
through that project, even if nobody edited the issues. For a single
unwindowed equality between the project key and an issue property, the
planner can probe the index for affected issues and reapply the policy
to those inputs. The private journal contributes moved and deleted keys.
Overlapping grants, broad probes, windows and gaps in history may require
evaluating the full affected selection. A projected feed can coalesce
multiple edits into one change of visible state.

## Seeded workloads

Use [`@party-stack/ontology-seed`](../ontology-seed/README.md) to generate linked,
schema-checked rows for demos and reproducible benchmarks. Generation does not
require a backend. For storage tests, pass the resulting rows to your fixture.

From the repository root, `node packages/ontology/bench/authorization.ts 100000 5 42 sqlite changes`
generates 1,000 projects and 100,000 tasks. It measures pulls after grants,
revocations and edits that leave visible state unchanged. It checks every
pull against an independent owner map, including which fields may be
disclosed. `count` is the size of the source. Only the authorized set
counts toward the feed's default 10,000-record membership limit.

Run `node packages/ontology/bench/authorization.ts 100000 5 42 sqlite query`
to compare authorized reads with an explicit owner filter on the same
storage. Each path must match a separate ownership model for both five
tasks per project and all linked tasks. It also checks a standalone task page, a visible key and a hidden key against
an explicit `EXISTS` query. The report includes statement
counts and elapsed times, excluding one warm-up per case.

## Installing a versioned contract

See the [complete module API and worked example](MODULES.md).
Use `deploy(release, bindings)` from `/owned` to resolve code and install an upgrade.
For an already resolved release pass its manifest as `module` and its callable functions
to `makeOwnedBackend`.
`ir` still opens unversioned stores. See [planning a module upgrade](../ontology-storage/README.md#planning-a-module-upgrade)
for the Notes release used here.

```ts
const current =
    yield *
    makeOwnedBackend({
        namespace: "notes",
        module: notes.manifest,
        adopt: ["1"], // Only when upgrading an unversioned store whose layout is known.
    });
const { ir, backend } = yield * current.atRevision("1");
const { data: result } = yield * backend.execute(oldDocument);
```

Opening the same release again is a no-op. Pass `expected: null` to require an
empty store, or `expected: { revision, generation }` for a compare-and-swap.
The persisted generation changes on every release, including code and index
changes. Existing handles fail on their next storage operation. Open a fresh
backend after deployment and rebind routes. A data rewrite also fences old
journal cursors. Acquire a fresh snapshot before resuming.

Use [`prepareOwnedUpgrade`](../ontology-storage/MIGRATIONS.md) to keep the existing
backend serving during a backfill. Reopening the same `operationId` resumes a
checkpoint. The host explicitly drives the operation to activation or cancellation.

`atRevision` binds a previously published definition to the current backend.
An old finite or live query runs over a consistent current snapshot. Only
reversible field projections can serve old reads. Missing fields, unsupported
conversions, historical private policy definitions and unproved custom mutations
fail closed. For an authorized view, pass the result of `projectOntologyBackend`
as the second argument. This applies current permissions before projecting the
old field names. Only expose old public contracts the principal may know.
The compatibility view declines retained delivery, raw history, decryption,
file access and function execution. Use the current binding for those operations.

An old action is translated, then authorized and executed by the current binding.
The stored receipt preserves the original invocation identity. A retry of the same
operation within retention may also arrive using the new names. The owner only
matches across revisions when every original argument is recoverable. A missing
proof conflicts instead of invoking the action again. Keep the invocation ID,
replay values and attachment bytes stable on retry.

### Administrative changes

Use a dedicated [writable metadata backend](MODULES.md#administrative-metadata)
to edit a draft with the `patchOntology` action. Static metadata stays read-only.
The action requires the current draft's `expectedVersion`. Its invocation ID deduplicates
retries within the authorized principal's partition. Read the new definition with
`loadDefinition`, review its migration plan, then build and deploy a release separately.
