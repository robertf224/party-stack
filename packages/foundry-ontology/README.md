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

### Previewing actions while the catalog loads

Use the existing metadata ontology for a finite query while a pin downloads the
complete catalog. The backend owns authentication, Foundry filters and pagination.
Pass a fresh signal for each search and abort superseded requests.

```ts
import { escapeLike, ilike, like, or, queryBuilder } from "@party-stack/ontology/query";
import type { MetaOntology } from "@party-stack/ontology";

const query = queryBuilder<MetaOntology>();
const pattern = `%${escapeLike(text)}%`;
const choices = await hostMetaOntology.query(
    query
        .from({ action: "ActionType" })
        .where(({ action }) => or(like(action.name, pattern), ilike(action.displayName, pattern)))
        .orderBy(({ action }) => action.displayName)
        .orderBy(({ action }) => action.name)
        .limit(10)
        .select(({ action }) => ({ id: action.id, name: action.name, displayName: action.displayName })),
    { signal }
);
```

The fast path handles direct projections of these three fields and the four
object-type lists below. Order by display name, optionally followed by name, and
set a limit. Use `.offset(10).limit(10)` for a second window. Each query starts
from the beginning of the search. The backend follows empty pages, checks the
filter locally and reads through ties before applying the offset and limit.

To narrow the choices, add a `.where()` with the object type's API name.
Import `contains`, `and`, `eq` and `length` from `@party-stack/ontology/query`.

```ts
.where(({ action }) =>
    and(contains(action.createdObjectTypes, "Task"), eq(length(action.createdObjectTypes), 1))
)
```

- `inputObjectTypes` lists references in parameters, including function-backed actions.
- `createdObjectTypes` keeps one entry per create step. The length check above
  restricts the result to actions that create exactly one object.
- `updatedObjectTypes` and `deletedObjectTypes` identify targets by the parameters
  referenced in the corresponding rules.

Foundry resolves each distinct object name once per request. Positive mutation
filters can use the full-logic search endpoint. General and input searches use
ordinary search to retain function-backed actions. Plain name projections skip
both the logic batch and OMS enrichment. Projected rows never establish replica
coverage. Read the whole action by ID when selected and use live results when
the pin is ready.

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
