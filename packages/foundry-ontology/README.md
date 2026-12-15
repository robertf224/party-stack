# foundry-ontology

Native Foundry data, metadata, and account-connection capabilities.

## Resumable object pages

The backends returned by `makeFoundryBackend` and `makeFoundryOntologyBackend`
implement `FoundrySnapshotReader`. Its `readSnapshotPage` method reads selected properties of one
object type from a Foundry snapshot, a page at a time. Use it for a bulk download that
can stop after any page and continue after a restart. Accept a `FoundrySnapshotReader`
in code that needs only this operation.

```ts
import { makeFoundryBackend } from "@party-stack/foundry-ontology";
import { Effect } from "effect";

const download = Effect.gen(function* () {
    const backend = yield* makeFoundryBackend(options);
    const query = { objectType: "Task", select: ["label"], pageSize: 500 };
    const saved = yield* loadProgress();
    if (saved?.done) return;
    let cursor = saved?.cursor;
    do {
        const page = yield* backend.readSnapshotPage({ ...query, cursor });
        cursor = page.nextCursor;
        // One transaction writes the rows, the cursor and the completion marker.
        yield* savePage(page.rows, { cursor, done: cursor === undefined });
    } while (cursor !== undefined);
});
await Effect.runPromise(Effect.scoped(download), { signal });
```

- **Commit each page's rows and its `nextCursor` together.** If the app stops
  before the commit, the saved cursor reads that page again, so write rows by key.
- **A page without a `nextCursor` is the last one.** A short or empty page can
  still have one. Save a completion marker with the last page, because a missing cursor
  alone looks the same as a download that never started.
- **Save the cursor as opaque text.** It continues only the object type,
  selection, `where`, `orderBy` and source it came from, and keeps the original page size.
  It holds Foundry's page token but no credentials or filter values. It doesn't identify
  the signed-in user, so keep each user's progress separate.
- **Each row has the primary key and the selected properties.** Store these partial rows
  apart from complete replica objects. The shared ontology RPC and replica APIs don't
  offer this operation.

Use the `kind` of a `BackendError` to decide how to resume.

- **`ResultExpired`** means Foundry no longer accepts the saved position, or this version of the
  package doesn't support the cursor's format. Discard the rows and cursor, and start a new
  snapshot.
- **`Unavailable`** means the snapshot went stale before its first page, or Foundry can't be
  reached. Retry the same request.
- **`InvalidRequest`** can mean the cursor is malformed or belongs to a different query or source,
  which is checked before any request. Discard saved progress when you change a query.
  Foundry also stops after 10,000 objects of a type that uses Object Storage V1. Narrow the
  filter in that case, because a new snapshot stops at the same place.
- **`InvalidResponse`** can mean a malformed row, a repeated key within a page or an
  integer key JavaScript cannot represent exactly. The reader rejects the entire page.

The reader leaves storage, retry timing and refresh policy to the caller.

## Metadata queries

Open a native metadata backend with selected Connect egress:

```ts
import { makeFoundryMetadataBackend } from "@party-stack/foundry-ontology";
import { Effect } from "effect";
import type { ConnectionAccess } from "@party-stack/connect";

export const openMetadataBackend = Effect.fn("App.openMetadataBackend")(function* (access: ConnectionAccess) {
    return yield* makeFoundryMetadataBackend({
        baseUrl: access.serviceInstance.instanceUrl,
        ontologyId: "ri.ontology.main.ontology.example",
        egress: access.egress,
        refetchInterval: 30_000,
    });
});
```

Object-type name and RID filters use Foundry's batch lookup endpoints. Value-type
name filters use direct lookups. Link queries constrained by an object type load
that type's outgoing links and the inverse definitions needed to reconstruct each
link. Unbounded queries use the corresponding listing endpoints.

The backend narrows provider requests where it can prove they include every
matching row. The shared query engine then applies residual predicates, ordering,
and limits. A bounded fetch never certifies that the whole object type is loaded.

Equality, `in`, array `contains`, ranges and missing-value checks are sent as
exact Foundry filters, and so is a negation of an exact filter, with Foundry's `not`.
Foundry's `isNull` is also true for an empty array, which is exactly a length of 0
(a missing list has length 0). So `length(list) == 0`, and the equivalent `< 1` or
`<= 0`, is sent as `isNull`, and `> 0` or `>= 1` as its negation, both exact. A
missing-value check alone on an array is sent as `isNull`, a broader candidate. Other
array lengths and every string length are evaluated locally.
Foundry's `wildcard` matches single lowercased tokens and rejects a leading `*`, so
a `like`/`ilike` pattern that starts with a word is sent as that word's prefix, a
broader candidate; patterns starting with a wildcard or punctuation stay local. A
`like` without wildcards is exact equality.

`refetchInterval` supplies a recommended polling interval, in milliseconds. The
replica schedules polling; the adapter does not run a separate timer. `false`
disables the recommendation, and omission defaults to no polling. An explicit
replica demand refresh policy takes precedence.

Metadata is an ordinary backend, usable directly for native pull or
with the shared meta ontology IR in a replica. `makeFoundryBackend` opens a data
backend; `makeFoundryAdminBackend` from the `users` export opens the explicit users
ontology. These helpers do not create SDK views or installations.

For saved connections, register `makeFoundryServiceConnector` with Connect and
acquire authenticated egress through `connect.connections.acquire(connectionRef)`.
Pass that egress to the normal backend constructor. `makeOntologyServer` routes
Connect and managed replicas through the same ontology protocol;
`serveOntologyWorker(server)` binds it to a worker transport. In tabs, `createAuthenticationClient`
handles authentication and `OntologyEnvironmentProvider` opens named views. See the
[Foundry guide](../../apps/website/content/docs/foundry.mdx) for the complete setup.

## Link metadata

- Only FK-backed Foundry links are converted into Party Stack IR.
- Non-FK / object-backed links are omitted (unsupported; no synthetic FK).

## Action metadata

Uses public Foundry APIs (`ActionTypesV2` / `ActionTypesFullMetadata`) for:

- Action parameter and type conversion
- Full logic-rule conversion
- Synthetic UUID / current-time default parameters from public logic metadata

Foundry UI prefills are loaded from the private OMS bulk metadata endpoint when
available. Static values and object-parameter property references become action
parameter defaults. Closed string one-of constraints and text regex constraints
are used when public metadata does not provide them. Open string one-of values
are preserved as suggestions. Object-query and struct-field prefills are omitted
until the expression model supports them, and failures from the private endpoint
do not prevent public action metadata from loading.

## Native backend integration

Object, metadata, and Admin Users reads use the native backend's Effect-valued
`loadSubset` interface. Replica owns demand, persistent rows, action receipts,
confirmation reads, and optimistic state; TanStack collections materialize that
state for applications. Provider collection-option helpers are no longer exported.

The Foundry backend uses the scoped Effect object-set watcher. Watch messages are
invalidation hints; Replica refreshes the affected demand. They do not establish a
durable edits-history cursor. Actions save receipts before confirmation reads, so
a failed read does not cause the action to be submitted again.

`makeFoundryServiceConnector(options)` registers native OAuth exchange, refresh,
identity verification, and authenticated HTTP/WebSocket egress. Credentials remain
beside the backend. Interactive OAuth uses the ordinary Connect actions and the
tab runtime's browser presentation capability. Opening a saved connection does
not start interactive authentication.
