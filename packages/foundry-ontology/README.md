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
backend. `makeFoundryAdminBackend` from `@party-stack/foundry-ontology/admin`
opens `foundryAdminOntology`, a read-only directory of `FoundryUser`,
`FoundryGroup` and `FoundryGroupMembership`. Both types have a `memberships`
link. Each membership links back to a `user` and a `group`.

```ts
import { foundryAdminOntology } from "@party-stack/foundry-ontology/admin";
import { eq, queryBuilder, related } from "@party-stack/ontology-spec/query";

const q = queryBuilder<typeof foundryAdminOntology.Type>();
const directory = q
    .from({ user: "FoundryUser" })
    .where(({ user }) => eq(user.id, userId))
    .select(({ user }) => ({
        username: user.username,
        memberships: q.from({ m: related(user, "memberships") }).select(({ m }) => ({ group: m.groupId })),
    }));
```

The adapter reads [effective groups](https://www.palantir.com/docs/foundry/api/admin-v2-resources/group-memberships/list-group-memberships)
or [effective users](https://www.palantir.com/docs/foundry/api/admin-v2-resources/group-members/list-group-members)
with `transitive=true`. It skips nested groups in the list of users and
deduplicates each user/group pair. It requires a user ID, group ID or
membership ID. All pages count toward the same read budget. An existing
membership ID triggers a fresh lookup. A cached result may lag a revocation,
so enforce access at the authority when performing the operation.

Use `projectFoundryUsers(name, lens)` to select and rename
fields before composing the directory with the data backend. The
[issue tracker](../../apps/issue-tracker/src/app/foundry.ts) uses its own
`User` type and projects profile pictures onto its avatar field.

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

### Submission criteria

By default a pull leaves submission criteria in Foundry. To include portable
checks and their failure messages in a distributed definition, explicitly list
the approved action type RIDs in `foundryTarget({ ..., submissionCriteria: [rid] })`.
The adapter checks rule read permissions and parameter identity. It supports
boolean combinations of comparisons on required, editable inputs, including
numeric ordering, list membership and list length. It skips a whole criterion
if any branch depends on the caller, groups, object properties, hidden inputs
or an unsupported operator.

To edit criteria, build a module with only the affected action contracts.
Declare a unique `code` and a public `message` for each check. Use a separate
deployment destination for the existing actions on a non-default branch.

```ts
const target = foundryTarget({
    baseUrl,
    ontologyRid,
    connection,
    deploy: {
        submissionCriteria: { createNote: actionTypeRid },
        ontologyBranchRid,
        expectedOntologyVersion,
    },
});
```

`ontology plan` reads those actions and dry-runs a single batch. Review the
new codes and the rule RIDs to update or remove. Pass the resulting digest
to `ontology deploy --review`. Deploy checks the branch version and proposed
changes again. It leaves the branch unmerged. This path uses the private
ontology metadata service and has been tested against SDK-shaped fixtures.

Previously imported native rules use their RID as the check code. Omitting
one preserves it. New checks carry a `party-stack.check` type class and are
managed as a set per action. An explicit `checks: []` removes every managed
check on the selected action. Omitting `checks` blocks that deployment.
Updates reject redacted actions and any native settings that the writer
cannot preserve, such as webhooks or notifications.

For a partial form, the adapter can use criteria visible to the current user
to report a condition that cannot pass. An unresolved or redacted alternative
can leave the result uncertain. A complete form uses Foundry’s `VALIDATE_ONLY`
mode and shows the configured failure message when Foundry provides one.
Foundry checks the actual submission. Direct function deployment rejects
modules with action types, including ones with input-only checks.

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

### One adapter per connection and access scope

`makeFoundryAdapter` supplies both parts of a dynamic replica. It reads a
selection through a metadata backend, then compiles a data backend for each
revision. Overlapping revisions share an SDK client, a request budget and an
object-set watcher. The connection object retains the encrypted credential.
The adapter receives only the permission read from `row.access.api`.

```ts
import { makeFoundryAdapter } from "@party-stack/foundry-ontology";
import { makeInstancePool } from "@party-stack/ontology-host";
import { makeReplica } from "@party-stack/ontology-replica";
import { moduleFingerprint } from "@party-stack/ontology-storage/module";
import { Platform, Runtime } from "@party-stack/runtime";
import { Effect, Stream } from "effect";
import type { EgressReference, QueryDocument } from "@party-stack/ontology-spec";

type Address = { user: string; access: EgressReference; ontologyId: string };

// Run once per deployment and approved origin. accounts is a binding to
// Connect. The host verifies user and obtains access from the selected row.
const instances = Effect.gen(function* () {
    const platform = yield* Platform;
    return yield* makeInstancePool(
        Effect.fnUntraced(function* (address: Address) {
            const { user, access, ontologyId } = address;
            const view = yield* accounts.get({ user });
            const grant = yield* view.egress!.open(access);
            const adapter = yield* makeFoundryAdapter({
                baseUrl,
                ontologyId,
                context: view.context,
                egress: grant,
                select: { objectTypeNames: ["Task"], actionTypeNames: [], functionNames: [] },
                maxConcurrentRequests: 4,
            });
            const runtime = yield* platform.acquire({
                owner: user,
                namespace: moduleFingerprint([deploymentId, baseUrl, address]),
            });
            const replica = yield* makeReplica({
                ...adapter,
                demand: { idleRetentionMs: 0 },
            }).pipe(Effect.provideService(Runtime, runtime));

            // Only this host sees the raw cache. Check the current grant
            // when a request arrives and when delivering a cached batch.
            return (query: QueryDocument) =>
                Stream.unwrap(
                    grant.check.pipe(Effect.map(() => replica.liveQuery(query, { waitFor: "complete" })))
                ).pipe(Stream.tap(() => grant.check));
        }),
        { idleRetentionMs: 60_000 }
    );
});
```

Keep the pool in the host scope. In each request scope, use the verified
account and the handle from a readable row.

```ts
const watch = yield * pool.get({ user, access: row.access.api, ontologyId });
yield * Stream.runForEach(watch(query), deliver);
```

The pool owns the grant and replica. Closing the first request leaves the
other readers connected. Include tenant and every other visibility scope in
the address if a pool spans them. Keep secrets out of the address.

`grant.check` tests access to the handle in the current host policy.
It does not call Foundry or prove upstream permission or freshness. A
remote-only change requires a provider signal or a fresh authorized read.
Keep this policy separate from any offline download permission. Use
`pool.invalidate(address)` to retire an instance and supply a cleanup
effect to erase persistent state if required. Reopen under the current
grants after an identity change.

The first upstream watch opens the socket. Equivalent object sets share a
registration. Closing the last watch closes the socket. The pool and
the replica have separate lifetimes. The example keeps the instance warm
for a minute but releases idle demand immediately. The replica normally
holds a released query for five seconds to absorb remounts. A persistent
pin can keep that query active. Set the pool's `idleRetentionMs` to zero
to release the entire replica with the last borrower.

On return, a live read can show retained data while it catches up.
`waitFor: "complete"` waits for valid coverage, including a new snapshot
when a disconnected page was the only proof of its filter. Completeness
describes one revision and carries no general freshness guarantee.

Pass `watch: false` for HTTP alone or set `heartbeatMs`,
`responseTimeoutMs` and `retryDelayMs` inside `watch`. A lagging consumer
that overflows its queue invalidates its coverage and reads a new snapshot.
Sibling consumers can keep receiving row updates. Reconnects repair current
state. To observe every transition, use a replayable source.

The [hosted test](src/hosted.test.ts) uses synthetic provider responses with
real SDK requests, encrypted grants, overlapping views and revocation.
The [Workers test](../durable-object-runtime/test/connection.test.ts) runs
two RPC clients against the same named Durable Object.

## Read limits

The data and Admin backends each have an independent row budget (see `ReadLimits` and [the live view's guide](../ontology/read-limits.md)):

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

| Read                                                            | Fetches                                    |
| --------------------------------------------------------------- | ------------------------------------------ |
| A limit of 0                                                    | Nothing, without a request                 |
| A filter that names primary keys, as many as fit the budget     | Those rows, sorted and filtered locally    |
| An exact filter and cursor, sorted by strings, numbers or dates | Its window, by pages, however large        |
| A filter Foundry can only approximate, such as `ilike`          | Rows in order until the window fills       |
| A sort Foundry cannot serve, or rejects                         | Every match by primary key, sorted locally |
| No limit                                                        | Every match by primary key                 |
| Users and groups                                                | Directory ID, list or user search results  |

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

Directory reads count each candidate, even when Admin sends more than
requested. A read over budget fails before returning incomplete coverage.

## Use native monitors

Import `foundryAutomateOntology` from `@party-stack/foundry-ontology/automate`.
Keep the application schema focused on the objects and actions the monitor
uses. In this example `sweep` is a native action with no required parameters.

```ts
import { foundryAutomateOntology } from "@party-stack/foundry-ontology/automate";
import { implementOntology, onSchedule } from "@party-stack/ontology-spec";
import { buildModule } from "@party-stack/ontology-storage/module";

const release = buildModule(
    implementOntology(ontology, {
        objects: [
            {
                ontology: foundryAutomateOntology,
                values: {
                    Automation: [
                        {
                            id: "cleanup",
                            title: "Cleanup",
                            subscription: onSchedule({ every: { minutes: 10 } }, { actionType: "sweep" }),
                        },
                    ],
                },
            },
        ],
    })
);
const { automations, blockers } = yield * target.plan(release);
```

Planning never requests credentials or modifies Foundry. Each supported
entry carries a `createAutomation` request. A module key such as `cleanup`
identifies the desired resource. Foundry assigns the actual RID. An
application-owned subscription property needs an owned host. Naming a
domain type `Automation` does not change that requirement.

For `onEnter` the compiler requires an exact filter over one object type and
a single affected-object action parameter with stable RIDs. A broader set
would miss entries caused by the remaining filter. For `onSchedule` the
interval must translate exactly to UTC cron. For example, `*/7` would restart
at the top of every hour and break a seven-minute interval. An unsupported
plan includes the reason. The compiler also refuses to embed session data
in a saved filter.

`makeFoundryAutomateBackend({ baseUrl, egress, folder, ontology })`
opens a view of the selected folder. Use Foundry RIDs for both locations.
A read only needs access to the folder. Creating a draft looks up the named
action and the query's object type through the same connection. A deployment
can pass its pinned `release` to plan against that exact contract instead.
The monitor service defaults to
`/object-sentinel/api`. Use `monitorApi` to override it on the same origin.
The folder and monitor APIs must both grant access. Each `Automation` has a
provider RID, a title and an opaque `subscription` handle for the current
version. The backend reads each version directly from Foundry.

Applying a supported `createAutomation` action validates the draft with
Foundry first. If validation reports errors or project scope issues, creation
stops. Otherwise, the adapter creates a **disabled, unpublished draft**.
The connected account supplies the subscriber. For an object trigger,
provide `resolveObjectSet` to read back the saved versioned set and its ontology
so the adapter can verify an exact match. The action returns the new RID.
A lost response or an HTTP 400 during creation can leave a folder entry,
even if the monitor is missing. Inspect the folder before retrying.
Use `draftFoundryMonitor` for a local preview of the request. The deployment
target still refuses to publish monitors. A mixed release with unsupported
resources fails preflight before function publication.

## Foundry source administration

Use `@party-stack/foundry-ontology/connectivity` for existing HTTPS REST
sources on Foundry workers. Open one backend per authenticated account and
supply the exact sources this installation manages. The origin includes the
scheme and the optional port. Two sources at one origin can use different
credentials. Foundry authorizes each operation under the connected account.

Each `Source` exposes its RID, origin, attached `policyRids`, `exportsEnabled`
and `repositoryImportsEnabled`. It never returns credentials or a usable
`access` handle. A normal query can find the configured sources that use
a policy.

```ts
import {
    foundryConnectivityOntology,
    makeFoundryConnectivityBackend,
} from "@party-stack/foundry-ontology/connectivity";
import { queryData } from "@party-stack/ontology-backend";
import { queryBuilder, compileQuery, contains } from "@party-stack/ontology-spec/query";
import { Effect } from "effect";

const options = { baseUrl, egress, sources: [{ rid: weatherSourceRid, origin: "https://weather.example" }] };
const q = queryBuilder<typeof foundryConnectivityOntology.Type>();
const affected = q
    .from({ source: "Source" })
    .where(({ source }) => contains(source.policyRids, policyRid))
    .select(({ source }) => ({ rid: source.rid, policies: source.policyRids }));

const inspect = Effect.scoped(
    Effect.gen(function* () {
        const settings = yield* makeFoundryConnectivityBackend(options);
        const query = compileQuery({ affected }, { ir: foundryConnectivityOntology });
        return yield* queryData(settings, query.document);
    })
);
```

To change attachments, supply the exact set the reviewer saw and the full
desired set. An empty `policies` list removes every attachment on this source.

```ts
const update = Effect.scoped(
    Effect.gen(function* () {
        const settings = yield* makeFoundryConnectivityBackend(options);
        return yield* settings.applyAction({
            id: operationId,
            name: "setSourceEgressPolicies",
            parameters: {
                source: weatherSourceRid,
                expected: reviewedPolicyRids,
                policies: desiredPolicyRids,
            },
        });
    })
);
```

A stale review fails with `Conflict`. Changes serialize per source within
this backend. Foundry replaces the whole list without a conditional write,
so a concurrent edit outside the backend can still race the update. Each
change reads back the requested setting. If delivery or verification is
uncertain, inspect the source before deciding whether to try again.

`setSourceRepositoryImports({ source, enabled })` changes only the repository
import setting. `setSourceExports({ source, enabled })` requires Foundry's
[export permission](https://www.palantir.com/docs/foundry/api/v2/connectivity-v2-resources/connections/update-export-settings-for-connection/).
The adapter leaves exceptional markings settings to Control Panel.
Policy attachment and repository imports use version-sensitive Data
Connection service contracts. Test changes on a non-production source
before using them in another enrollment.

Request, approve and revoke the underlying network policies in
[Control Panel](https://www.palantir.com/docs/foundry/administration/configure-egress).
Pending, paused and revoked policies can be attached. An attachment alone
does not establish that traffic will pass.

## Function source imports

The same `Source` contract supplies a native Functions import. The installer
can select the source with an ordinary object reference input.

```ts
import { foundrySources } from "@party-stack/foundry-ontology/connectivity";
import { schema as s } from "@party-stack/ontology-spec";
import { build, egressAuthority, getObject, module, provide } from "@party-stack/ontology/module";

const weather = provide(foundrySources, {
    https: egressAuthority("https://weather.example/v1"),
});
const weatherApp = module({
    imports: { source: s.objectReference("Source", "string") },
    build({ source }) {
        const api = getObject(weather, "Source", source).access;
        return { forecast: provide(forecast, { api }) };
    },
});
const graph = build(provide(weatherApp, { source: weatherSourceRid }).forecast);
```

The release pins the source selection. Each function that depends on `api`
receives a native code import for that RID. The generated wrapper enforces
the HTTPS boundary. Publication rechecks the current origin, policy
attachments, exports and repository imports before writing. It never
updates source permissions. Foundry still enforces policy status and
workload permissions when the function runs. A live host directory,
custom signing code and WebSockets cannot be compiled to a fixed Foundry
source.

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
