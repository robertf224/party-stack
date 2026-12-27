# foundry-ontology

Native Foundry data, metadata, and account-connection capabilities.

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

Object, metadata and Admin Users reads use the shared backend query planner.
The replica manages demand, persistent rows, action receipts, confirmation
reads and optimistic state. Read the live result with `ontology.liveQuery` or
the React hooks. Use `metaQuery` from `@party-stack/ontology` for metadata
and `foundryPlatformQuery` from `@party-stack/foundry-ontology/platform/query`
for the platform ontology.

See [read limits](#read-limits) for how the default factor of 2 and ceiling of 10,000
bound candidate reads.

The Foundry backend uses the scoped Effect object-set watcher. Watch messages are
invalidation hints; Replica refreshes the affected demand. They do not establish a
durable edits-history cursor. Actions save receipts before confirmation reads, so
a failed read does not cause the action to be submitted again.

`makeFoundryServiceConnector(options)` registers native OAuth exchange, refresh,
identity verification, and authenticated HTTP/WebSocket egress. Credentials remain
beside the backend. Interactive OAuth uses the ordinary Connect actions and the
tab runtime's browser presentation capability. Opening a saved connection does
not start interactive authentication.

## Read limits

Every object and user read of `makeFoundryBackend` and `makeFoundryOntologyBackend` has a row
budget (see `ReadLimits` and [the live view's guide](../ontology/read-limits.md)):

- `maxOverfetchFactor` (default 2): a read with a limit may fetch this many times its
  `offset + limit` to apply a filter, sort or cursor Foundry cannot. At least 1.
- `maxUnboundedRows` (default 10,000): no read fetches more than this many rows unless it asks
  for more itself, and a read without a limit fetches up to this many.

A read that needs more fails with a non-retryable `NotImplemented` error that says what to change,
naming properties and operators, never the values compared. The adapter requests at most one row
past the budget to detect overflow. The Admin Users endpoint can send a larger page than requested
(see below). A server that projects its errors replaces the message.

Direct replicas inherit these limits. RPC clients plan their own reads. To read every row,
set both limits to `Infinity`. One-time queries, pins (downloads) and policy evaluation are reads
too: a pin of a larger set needs a larger `maxUnboundedRows`.

| Read                                                            | Fetches                                     |
| --------------------------------------------------------------- | ------------------------------------------- |
| A limit of 0                                                    | Nothing, without a request                  |
| A filter that names primary keys, as many as fit the budget     | Those rows, sorted and filtered locally     |
| An exact filter and cursor, sorted by strings, numbers or dates | Its window, by pages, however large         |
| A filter Foundry can only approximate, such as `ilike`          | Rows in order until the window fills        |
| A sort Foundry cannot serve, or rejects                         | Every match by primary key, sorted locally  |
| No limit                                                        | Every match by primary key                  |
| Users                                                           | The users an ID lookup, list or search gets |

Anything but the first three counts against the budget, and fails when it runs out. Without a
limit, the budget is `maxUnboundedRows`; with one, it is `offset + limit` times
`maxOverfetchFactor`, at most `maxUnboundedRows` and never less than `offset + limit`. The budget
counts rows fetched, not rows that match: a filter Foundry approximates counts every row it sends.
A replica can request up to 32 spare rows inside that budget. Spare rows never increase it.
If Foundry rejects a sort after part of the window has loaded, those rows still count against
the same budget when the adapter switches to reading by primary key.

Foundry can ignore the page size on continuation requests. After a nonempty page, the adapter
starts a fresh search after its last row and asks only for what is left. Empty pages continue by
token. A repeated token fails with `InvalidResponse`. Each fresh search can see newer data: if a row
moves between two and comes back twice, the read fails with a retryable `Unavailable` error. A page
larger than requested is an `InvalidResponse`.

Foundry sorts strings by UTF-16 code unit and filters ranges by code point. The two disagree
about characters from U+D800 up, so a page cannot start exactly after a row holding one in its
sort. A request with such a cursor reads the rows before it again, within the budget. A page that
ends on one goes on by token when a whole page of the size it first asked for fits the budget,
and fails otherwise.

Whether a string struct field can be compared exactly depends on its Selectable render hint. A
filter on one without the hint, or while the hint lookup fails, reads rows Foundry approximates
and counts them against the budget. If a temporary lookup failure prevents a read from
fitting, retrying checks the metadata again immediately. A sign-in failure remains
`Unauthenticated` when the read depends on that metadata.

The users integration's `loadSubset` receives the budget as `maxRows`. The built-in integration
counts the entire response even when Admin sends more users than requested. It stops at the
first page over budget and reports the count with no rows and `complete: false`. The backend
rejects that read. A custom integration that ignores `maxRows` can fetch more, but the backend
still rejects an over-budget result.

## Plan a native automation

Use `yield* target.plan(release)` to check a Foundry target before acquiring
credentials. Each `automations` entry describes an exact objects-added
candidate or identifies an unsupported requirement. The draft compiler accepts
one object type, an exactly translated filter and one affected-object action
parameter. It requires the object, action and parameter RIDs from Foundry. A
parameter API name by itself is insufficient.

`draftFoundryMonitor(candidate, { parentRid, userId, saved })` describes a
disabled, unpublished monitor. Supply the versioned object-set RID, ontology
RID and the object set read back from the destination in `saved`. Inspecting
a plan or building a draft makes no remote changes. The publishing path still
supports stateless functions only. A monitor or any other unsupported resource
blocks the entire deployment before publication.

The draft keeps one action per qualifying object. An explicit `concurrency`
sets the effect's `executionSettings.batchSize` as a candidate throughput hint.
The SDK accepts this shape. Its scheduling behavior still needs verification
in a live monitor.

When a Party Stack runtime owns the deployment and reads Foundry as an
upstream, it can run the [portable observer](../ontology-automations/README.md)
with its own durable state. That is an explicit deployment choice. Never
enable both executors for one rule.

## Preview object security

Inspect `(yield* target.plan(release)).objectPolicies`. A `rowFilter`
candidate grants entire objects through positive equality tests against
string or boolean constants or the current user's string ID. Multiple
complete grants combine with OR. An incomplete grant, a correlated read,
an unsupported condition or a hidden object type blocks the translation.

`draftFoundryObjectPolicy(candidate, { ontologyRid, object, user: "foundryUserId", additionalMandatory })`
produces a single proposed primary-key group for a new data source. Supply
the full ontology metadata service object and both mandatory marking lists.
The compiler checks the property RIDs, resolves their separate modification
IDs and rejects redacted metadata or changed comparison types.

This draft has no publishing path. Before installing native security, review
[Foundry object permissions](https://www.palantir.com/docs/foundry/object-permissioning/object-security-policies)
including access to backing data, existing property groups and mandatory
controls. Applying a policy can remove the need for viewer access to
backing data. Action and function permissions require separate review.
