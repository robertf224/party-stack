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

Object, metadata, and Admin Users reads use the native backend's Effect-valued
`loadSubset` interface. Replica owns demand, persistent rows, action receipts,
confirmation reads, and optimistic state; TanStack collections materialize that
state for applications. Provider collection-option helpers are no longer exported.

See [bounded windows](#bounded-windows) for failing limited reads that Foundry cannot answer
without extra rows.

The Foundry backend uses the scoped Effect object-set watcher. Watch messages are
invalidation hints; Replica refreshes the affected demand. They do not establish a
durable edits-history cursor. Actions save receipts before confirmation reads, so
a failed read does not cause the action to be submitted again.

`makeFoundryServiceConnector(options)` registers native OAuth exchange, refresh,
identity verification, and authenticated HTTP/WebSocket egress. Credentials remain
beside the backend. Interactive OAuth uses the ordinary Connect actions and the
tab runtime's browser presentation capability. Opening a saved connection does
not start interactive authentication.

## Bounded windows

Set `requireBoundedWindows: true` on `makeFoundryBackend` or `makeFoundryOntologyBackend` to
read at most `offset + limit` rows for each limited object read. A read that needs more fails
with a non-retryable `NotImplemented` error that says what to change. When the query alone shows
that, it fails before any request. A server that projects its errors replaces the message.

Live views of the backend then also fail limited queries whose limit they cannot pass on, unless
the view overrides this setting. If TanStack DB removes a limit before the collection sees
it, use [`"all-reads"` on that view](../ontology/bounded-windows.md). The backend setting
alone leaves unlimited reads unchanged. Bounds apply per request, including any spare rows
the replica requests. They do not cap the total work of a compound query or policy evaluation.

| Limited read                                                     | Result                                      |
| ---------------------------------------------------------------- | ------------------------------------------- |
| A limit of 0                                                     | Empty, without a request                    |
| A filter that names no more primary keys than `offset + limit`   | Those rows, sorted and filtered locally     |
| An exact filter and cursor, sorted by strings, numbers or dates  | Bounded pages in the requested order        |
| Users looked up by no more IDs than `offset + limit`             | Those users                                 |
| Other user reads                                                 | Refused: Foundry's user search has no limit |
| A sort Foundry cannot serve, or rejects                          | Refused, naming the property                |
| A filter Foundry can only approximate, such as `ilike`           | Refused, naming the condition               |
| `offset + limit` over 10,000                                     | Refused except for bounded ID lookups       |
| A cursor on a string with an emoji or a character from U+D800 up | Refused, naming the property                |

For an ordered live list, keep `offset + limit` at 9,968 or less to leave room for up to
32 spare rows. To go deeper, seek from the last displayed row with a supported cursor.

Foundry can ignore the page size on continuation requests. After a short, nonempty ordered
page, the adapter starts a fresh search after the last row and requests only the remaining
rows. Empty pages can continue by token. A repeated token fails with `InvalidResponse`.
Each fresh search can see newer data. If a row moves between the two and comes back twice, the read fails with a
retryable `Unavailable` error. A page larger than requested is an `InvalidResponse`.

Foundry sorts strings by UTF-16 code unit and filters ranges by code point. The two disagree
about characters from U+D800 up, so a page that starts after such a value could skip or repeat
rows. Read from the start instead, with a limit that counts the rows before the cursor, and drop
those rows. By default the adapter reads them again itself and logs a warning.

Whether a string struct field can be compared exactly depends on its Selectable render hint. If
the hint lookup fails temporarily, the next read retries it. A confirmed absence of the
hint requires changing the field or query.

A custom users integration is trusted with a limit only when its `maxRows` says how many users a
query fetches. `createFoundryUsersIntegration` provides it.
