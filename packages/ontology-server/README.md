# @party-stack/ontology-server

Transport bindings for native ontology backends and replicas, with policy-aware
describe/load/apply and structured errors. The server package does not depend on
the application SDK.

The package was renamed from `@party-stack/remote-ontology`. The replica-state RPC HTTP transport uses
streaming NDJSON over Fetch, rather than SSE/EventSource framing. The same Effect
RPC definition can run over worker ports.

## Serve a host binding

A binding already selects a deployment and checks its contract. The [host](../ontology-host/README.md)
owns runtime acquisition, storage, migrations and policy enforcement. The server
owns transport and the request or stream scope. For the `library` in the host
example, expose a single root. Clients query entries and follow their editor
references through that endpoint.

```ts
import { makeOntologyServer } from "@party-stack/ontology-server";
import { Effect } from "effect";
import type { BackendError } from "@party-stack/ontology-backend";
import type { OntologyBinding } from "@party-stack/ontology-host";

type Verify = (request?: Request) => Effect.Effect<{ tenant: string; user: string }, BackendError>;

export const publishLibrary = (books: OntologyBinding<typeof library>, verify: Verify) =>
    makeOntologyServer({
        bind: (request) => Effect.flatMap(verify(request), (caller) => books.get(caller)),
    });
```

The application supplies `verify` and must reject an absent or invalid session.
Only the trusted verifier supplies the tenant and actor. Use `routes` for distinct
public addresses. Each route must verify access before using a URL parameter
to construct trusted context. A hosted endpoint exposes the projected view.
To serve an existing backend directly, use one of the roles below.

## Mounts for callbacks, webhooks and installation

A module can export a portable HTTP description alongside its ontology.
Mount it explicitly on a trusted server. Each request gets a new, authorized view.
A deployment can ship this description in its release graph. For example,
`build({ ...ordersApp, router: hooks })` checks the routes against the
exported operations. The server can mount `graph.nodes[graph.root]!.router!`
from a verified release. The deployment plan includes the parameter mappings
for review. Publishing or deploying the graph never opens an HTTP route.

```ts
import { mount, serve, installations } from "@party-stack/ontology-server/http";
import { ingressAuthority, router } from "@party-stack/ontology-spec";

const hooks = router(orders, {
    "/paid": {
        actionType: "recordPayment",
        parameters: { order: { body: ["data", "orderId"] }, event: { header: "x-event" } },
        idempotencyKey: { header: "x-delivery-id" },
    },
    "/quote": { function: "quote" },
});

const listener = ingressAuthority("https://shop.example", { methods: ["GET", "POST"] });
const handle =
    yield *
    serve(listener, {
        "/v1": {
            "/orders": mount(hooks, ({ request, body }) =>
                Effect.flatMap(verifyProvider(request, body), (caller) => orderBinding.get(caller))
            ),
            "/account": mount(accounts.callbackRouter, ({ request }) =>
                Effect.flatMap(verifySession(request), (caller) => accountBinding.get(caller))
            ),
        },
        "/admin": installations(host),
    });
```

`handle(request)` returns an Effect that owns the entire request scope.
Mount paths match whole segments. For example, `"/:order"` binds a string
that a parameter can select with `{ path: "order" }`. Literal routes take
precedence. A POST accepts up to 1 MiB of JSON matching the
declared parameters. Authenticate with the headers and the original bytes
in `body`. For webhooks, verify the provider's signature, freshness and
delivery identity before opening a view. Omit `parameters` to forward
the whole JSON body. To map fields, select a header, JSON path, query
parameter (`{ query: "state" }`) or the full URL (`"url"`). GET handlers
must specify their parameters and GET actions require an explicit
`idempotencyKey`. Other actions default to the `Idempotency-Key` header.
Only a fingerprint of the key is used as the action ID. Retries use ordinary
action receipt semantics. Use the RPC transport for file uploads.

### Streaming and publication

A function returning a stream can use `stream: "ndjson"` or a GET with
`stream: "webSocket"` and explicit parameters. The listener must also
grant WebSocket upgrades. For a custom protocol, a trusted server can use
a `fetch` handler at the same mount point. Its request is a Web `Request`,
and its second argument contains path parameters and an `upgrade` operation.
Return a response or an upgrade after authentication. Only the listener
can accept the upgrade. It holds the caller's scope until the stream ends,
the client cancels or the listener closes.

```ts
const site = ingressAuthority("https://shop.example/v1", {
    methods: ["GET"],
    countries: ["US"],
    webSocket: true,
});
const handle =
    yield *
    serve(site, {
        "/rooms/:room": {
            fetch: (request, { params, upgrade }) =>
                Effect.gen(function* () {
                    const caller = yield* authenticateRoom(request, params.room);
                    return upgrade((channel) => serveRoom(caller, channel));
                }),
        },
    });
// In a Worker, pass the original incoming request to workerIngress.
return yield * handle(request, workerIngress(request));
```

`workerIngress` comes from `@party-stack/durable-object-runtime`.
It creates a `WebSocketPair` after admission and supplies Workers country
metadata. Other transports can supply `{ country, acceptWebSocket }`.
A country restriction fails closed without trusted metadata.

Use `ingressAccessModule` from `@party-stack/ontology/module` for reviewed
publication. Supply a narrowed listening authority and reviewer IDs with
`provide`. Deploy the resulting `access` ontology. A publisher requests the
verified release ID. A separate reviewer checks the URL, allowed methods,
countries, socket permission and release before approving the request.

```ts
const publication = publishedIngress(publisherView, {
    site, // The listener scope returned by the administration module
    request: requestId,
    release: graph.id,
});
const hook = mount(graph.nodes[graph.root]!.router!, authenticateVisitor, publication);
```

Here `publisherView` opens the access ontology as the publisher. Only the
server selects the verified release and publisher. Set `publication` on a
custom handler for the same checks. Revocation blocks new requests and
later stream frames. Authentication and domain policy still apply to every
visitor.

Connect exports a GET route at `/callback`. When composing it into a larger
application, use `router(app.ontology, accounts.callbackRouter.routes)` to check the
same mappings against the composed surface. Review all inputs before mounting
a route, particularly any headers forwarded to application code. Register the complete
`https://shop.example/v1/account/callback` on the OAuth application.
Start with the normal `beginAuthorization` action. The callback passes
the URL into `completeAuthorization` under the current account and returns
the connection ID as JSON. Both the stored attempt and the signed-in
user must match. Keep callback URLs out of request logs.

The optional admin mount takes a host whose installation policy authenticates
the HTTP request. The verifier and access policy belong to the server that
owns the installation. They must be available before the app is installed.
Publish the graph separately. POST `{ name, release }` to `/admin/plan`
with the release digest, then send `{ name, release, review }` to
`/admin/deploy`. The digest in `review` identifies what the user reviewed.
Deployment repeats authentication and planning, checks the review against the
current user and target, then asks the host to activate the plan. A changed
target or a different reviewer returns 409. Review again before retrying.

## Server roles

`makeOntologyServer` is a scoped, transport-neutral Effect. Configure one binding
or a table of routes. HTTP and worker helpers serve the same server. Choose the
role by where writes commit:

```ts
import { makeOntologyServer } from "@party-stack/ontology-server";
import { Effect } from "effect";
import type { OntologyBackendService } from "@party-stack/ontology-backend";
import type { OwnedBackendService } from "@party-stack/ontology-backend/owned";
import type { ReplicaService } from "@party-stack/ontology-replica";
import type { OntologyAuthenticate } from "@party-stack/ontology-server";
import type { OntologyIR } from "@party-stack/ontology-spec";

export const openServers = Effect.fn("App.openServers")(function* (options: {
    readonly owned: OwnedBackendService;
    readonly upstream: OntologyBackendService;
    readonly ir: OntologyIR;
    readonly readCache: ReplicaService;
    readonly replica: ReplicaService;
    readonly authenticate: OntologyAuthenticate;
}) {
    const { owned, upstream, ir, readCache, replica, authenticate } = options;

    // Authoritative storage; commits actions, receipts and journal atomically.
    const ownedServer = yield* makeOntologyServer({
        kind: "owned",
        backend: owned,
        authenticate,
    });

    // Direct forwarding, with no local outbox or client-session registry.
    const proxyServer = yield* makeOntologyServer({
        kind: "proxy",
        backend: upstream,
        ir,
        authenticate,
    });

    // Confirmed read cache; writes still forward directly to upstream.
    // Configure readCache with makeReplica({ ..., demand: { idleRetentionMs: 60_000, maxSubsets: 128 } }).
    const cachedServer = yield* makeOntologyServer({
        kind: "cached-proxy",
        backend: upstream,
        cache: readCache,
        authenticate,
    });

    // Intermediate replica: accepts durable local actions into its own outbox.
    const replicaServer = yield* makeOntologyServer({
        enableRealtime: true,
        kind: "replica",
        backend: upstream,
        replica,
        dangerouslyAllowInternalAccess: true,
    });
    return { ownedServer, proxyServer, cachedServer, replicaServer };
});
```

Configure several targets with the same constructor:

```ts
import { makeOntologyServer } from "@party-stack/ontology-server";
import { makeOntologyHttpHandler } from "@party-stack/ontology-server/rpc/http";
import { Effect } from "effect";
import type { BackendError, OntologyBackendService } from "@party-stack/ontology-backend";
import type { OwnedBackendService } from "@party-stack/ontology-backend/owned";
import type { OntologyAuthenticate } from "@party-stack/ontology-server";
import type { OntologyIR } from "@party-stack/ontology-spec";
import type { Scope } from "effect";

export const openHandler = Effect.fn("App.openHandler")(function* (options: {
    readonly owned: OwnedBackendService;
    readonly ir: OntologyIR;
    readonly authenticate: OntologyAuthenticate;
    readonly openForm: (formId: string) => Effect.Effect<OntologyBackendService, BackendError, Scope.Scope>;
}) {
    const { owned, ir, authenticate, openForm } = options;
    const server = yield* makeOntologyServer({
        routes: {
            issues: { kind: "owned", backend: owned, authenticate },
            "forms/:formId": {
                authenticate,
                open: Effect.fnUntraced(function* ({ formId }: Readonly<Record<string, string>>) {
                    return { kind: "proxy" as const, backend: yield* openForm(formId!), ir };
                }),
            },
        },
    });
    const handleRequest = yield* makeOntologyHttpHandler(server);
    return handleRequest;
});
```

Routes map transport addresses to bindings. Exact names take precedence over
parameters, which take precedence over wildcards. A route's `open` runs per request
after authentication. Acquire shared backends through a host or an instance pool.
A request retains its resources until the response or stream ends.

`makeOntologyHttpClient` and `makeOntologyWorkerClient` open a shared
`OntologyServerClient`. Select `client.ontology("editing/42")` for a named binding
or `client.ontology()` for a single one.

## Move replica ownership to the host

The replica host can run without any transport. To expose its downloads and
outbox on a **private device port**, use `replicaResolver`.

```ts
import { makeReplicaHost } from "@party-stack/ontology-host";
import { makeOntologyServer, replicaResolver } from "@party-stack/ontology-server";
import { Effect } from "effect";
import type { OntologyServerClient } from "@party-stack/ontology-server/rpc";

export const openDeviceServer = Effect.fn("App.openDeviceServer")(function* (
    client: OntologyServerClient,
    userId: string
) {
    const replicas = yield* makeReplicaHost({
        resolve: {
            "workspaces/:workspaceId": ({ workspaceId }) =>
                Effect.succeed({
                    upstream: { client, ontology: "workspaces/" + encodeURIComponent(workspaceId) },
                    context: { user: userId },
                    onDefinitionChange: "reset" as const,
                }),
        },
    });
    const server = yield* makeOntologyServer({
        enableRealtime: true,
        resolve: replicaResolver(replicas, { dangerouslyAllowInternalAccess: true }),
    });
    return { replicas, server };
});
```

Provide persistent `Platform` to `makeReplicaHost`. Keep this handle alongside
the server. Pull to refresh can call `replicas.syncOnce(name, { revalidate: true })`.
A headless task can list `replicas.partitions` and call `replicas.syncOnce(name)`.
Use `replicas.invalidate(name)` to release an owner and `replicas.forget(name)`
to delete its local data even after credentials expire. Keep the same trusted
account scope for the host's lifetime.

When upgrading, move the old `replicas.scope` to `makeReplicaHost({ scope, resolve })`
and keep partition names unchanged. Move `idleRetentionMs` to the host. Remove
`kind: "replica"` and access flags from managed declarations. A trusted
transport opts into internal commands explicitly in `replicaResolver`.

## Permissions and caches

There is no writes flag. IR policy controls read-only access. The role defines execution responsibility; it does not grant permission.
Only a private intermediate replica without a local IR policy exposes speculative
replica-state replication.
Owned, proxy and cached-proxy roles expose committed backend operations without
opening child replication sessions.

The read cache shares subset demand with scoped `RcMap` leases. Concurrent callers
share one demand. The idle timeout restarts after the last request releases its lease.
At capacity, the oldest idle demand is released first; RateLimited applies only when
every slot is in use. Active reads are never evicted. These configurable demand-count
bounds are independent from row GC and do not impose a byte budget. Forwarded
writes never enter the read cache's outbox. A successful receipt invalidates coverage
for its affected types; incomplete targets invalidate all types. The next read repairs
coverage. An invalidation IO failure cannot turn a committed action into a failed one.
Use a dedicated read-cache replica, bound to the same trusted upstream identity.

A `kind: "replica"` endpoint can include predictions and action state in a
retained live query for a trusted client session. Its ordinary queries still
serve committed upstream rows and its change feed keeps the upstream semantics. Protocol
`Submit` confirms durable parent acceptance. A child consumes the resulting state through its
subscription or a separate snapshot read. A failed read cannot undo acceptance. Stateless
`ApplyAction` waits for upstream confirmation.
The replica's surrounding scope must own its synchronization loop.

## Client synchronization

Finite queries and actions work by default. Opt into live queries, watches, change-feed
reads and replication sessions with `enableRealtime: true` on `makeOntologyServer`.
A routed server uses this as its default; an individual route can override it with
`enableRealtime: false`. Capabilities are advertised only when the backend and policy
support them, and no subscription is acquired until a client requests it. Disabled
synchronization calls are rejected, including direct RPC calls. Backend maintenance
and upstream sync are independent of this setting.

Error disclosure follows the route's IR policy automatically: policy-bound routes
project messages/issues; private no-policy routes forward the original typed error,
including its cause.
See the website's authorization boundaries guide for receipts and projected change feeds.

## Stateless backend operations

```ts
import { readObjects, type ActionRequest } from "@party-stack/ontology-backend";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { makeOntologyHttpBackend } from "@party-stack/ontology-server/rpc/http";
import { Effect } from "effect";
import { FetchHttpClient } from "effect/http";
import type { Query } from "@party-stack/ontology-storage";

export const readAndApply = Effect.fn("App.readAndApply")(function* (options: {
    readonly url: string;
    readonly query: Query;
    readonly invocation: ActionRequest;
}) {
    const { url, query, invocation } = options;
    const backend = yield* makeOntologyHttpBackend({ url }).pipe(Effect.provide(FetchHttpClient.layer));
    const snapshot = yield* readObjects(backend, objectSubset("Issue", query));
    const receipt = yield* backend.applyAction(invocation);
    return { snapshot, receipt };
});
```

Mount the endpoint so it accepts the trailing slash appended by Effect's HTTP
client (`/rpc/` as well as `/rpc`). These typed RPC calls do not open a replication client session. Describe advertises
whether incremental `PullChanges` and change hints are available; ordinary requests
need no session acknowledgment/bookkeeping. The same transport supports full/draft
validation, functions and explicit attachment/decrypt operations.

`makeOntologyServer` automatically installs finite hierarchical Query execution
when an ontology definition is available (inferred for owned, cached-proxy and
replica roles; supplied as `ir` or through `ontology` for a direct proxy).
Call it through `client.operations.query(document, inputs)`. No custom Query
handler is required. Owned queries share one storage read transaction. Other roles
use their final backend read path, including cache hits; multiple provider calls
do not imply a provider-wide atomic snapshot. Incomplete source subsets are rejected.
Policy-projected servers use the authorized query executor. The low-level RPC
binding still permits endpoints without schema/query execution, and returns
`NotImplemented` for a direct read on a session-only endpoint.

Source identity is supplied by the server's backend/source in Describe. An owned
backend generates and persists a namespace-scoped identity on initialization; deleting
that state creates a new source. Adapter backends supply stable provider identities
(Foundry base URL + ontology RID, Salesforce instance URL). A cached proxy retains
its upstream identity, while an intermediate replica has its own persisted identity.
Clients learn it from Describe; it is independent from schema revisions and login/session IDs.

`changes.watch` acquires wake-up hints for `changes.pull({ cursor })`. A feed declares
`mode: "journal"` for ordered commits or `mode: "projection"` for coalesced catch-up.
`watch` acquires subset invalidations independently of a journal. Both return
scoped Effects that establish and buffer the real subscription before returning its
stream. Policy composition establishes every dependency feed before it reports ready.
RPC sends its opening notification after acquisition; the remote backend client
consumes that notification as readiness rather than invalidating a just-started read.
Subsequent notifications still invalidate data or request reconnect repair.

Foundry uses `watch`. Salesforce currently uses polling because its CDC client does not yet
report reconnect gaps/stream health. Neither currently exposes a resumable native journal.

## Authorization and error disclosure

Supply `authenticate(request)` to resolve the IR context on each HTTP request.
The backend and HTTP owner are acquired once; request scopes own policy bindings,
active requests and streamed responses. `ir.policy` remains the domain permission
contract for objects, properties, actions and functions.

```ts
import { makeOntologyServer } from "@party-stack/ontology-server";
import { Effect } from "effect";
import type { OntologyBackendService } from "@party-stack/ontology-backend";
import type { OntologyAuthenticate } from "@party-stack/ontology-server";
import type { OntologyIR } from "@party-stack/ontology-spec";

export const openOwnedServer = Effect.fn("App.openOwnedServer")(function* (
    backend: OntologyBackendService,
    ir: OntologyIR,
    authenticatedContext: OntologyAuthenticate
) {
    return yield* makeOntologyServer({
        kind: "owned",
        backend,
        ir,
        authenticate: (request) => authenticatedContext(request),
    });
});
```

`authenticatedContext` is the application's Effect returning values matching the
IR context type, such as `{ user, tenant }`. It fails with `Unauthenticated` for a
missing/invalid session. The server applies policy on the final read path, including
cache hits. Public endpoints deny internal replication, diagnostics and administration.
Already authenticated native bindings can instead supply a fixed `context`.

`dangerouslyAllowInternalAccess` adds diagnostics and administrative commands: replica
status, traces, outbox recovery, local-data deletion and owner release, where supplied.
These can inspect or change state outside the caller's policy; enable them only for
callers allowed to operate the whole endpoint. The setting never disables IR policy:
reads, schema projection, action checks, parameter bindings and attachment guards
still apply. Trace recording is configured separately.

Use `true` for a private endpoint, or a synchronous predicate over validated context:

```ts
dangerouslyAllowInternalAccess: (context) => context.role === "internal-admin",
```

A route that acquires its backend declares `authenticate` and
`dangerouslyAllowInternalAccess` beside `open`, and `open` returns only the backend and
binding. Each request is authenticated before the route opens. If opening fails, a caller
allowed internal access gets the original error and everyone else a generic message; a
predicate needs `authenticate` for this. Replica routes require `true`.

Authentication still runs per request. A predicate must return a boolean; session
and database checks belong in `authenticate`. Worker helpers enable internal access
for private app ports. Without an IR policy, explicit internal access grants the raw
backend/replica protocol. With a policy, an owned server can deliver committed rows
and coalesced changes under the caller's grants. Raw journals, speculative edits,
and action arguments stay private. Providers without an equivalent projection use
authorized reads and invalidations.

The low-level RPC guard is internal permission enforcement for transport binders;
normal server construction has no `authorize` callback. Authentication does not
replace the IR policy or grant domain permissions by itself.

Owned execution binds parameters and evaluates policy/reference checks in the same
transaction as mutator reads/writes, receipt and journal publication. Shape validation,
idempotency lookup and staging external bytes can precede that transaction. Adapted
providers have their own authoritative transaction; the proxy enforces its policy
before forwarding. Neither grants nor request snapshots are retained across calls.

Caller filters are rewritten into policy grant paths where safe. Caller pagination
runs after authorization; policy windows remain semantic barriers. The full-policy
eager evaluator is private oracle infrastructure, not a configuration switch. A
future eager sync/offline pin controls demand acquisition and retention instead.

Context-only conditional selections specialize the public definition. Row-dependent
properties remain potentially available and optional; returned rows omit denied
cells. Filtering/ordering on conditionally available fields is conservatively denied.
The context definition and bound values form one shared contract, returned by
`Describe` together with the projected definition, capabilities, definition hash and
source ID. Keep credentials and private authentication state in server services.
Use a verified `user` to distinguish device caches. Hosted endpoints return an
opaque replica identity even when the ontology hides that field. The server
rechecks that identity on each operation. Use deployments or ontology
references to separate different authorities.

A gateway can replace the upstream context definition and policy with its own:

```ts
import { makeOntologyServer } from "@party-stack/ontology-server";
import { Type } from "@party-stack/ontology-spec";
import { Effect } from "effect";
import type { OntologyBackendService } from "@party-stack/ontology-backend";
import type { ReplicaService } from "@party-stack/ontology-replica";
import type { OntologyIR } from "@party-stack/ontology-spec";

export const openApprovalGateway = Effect.fn("App.openApprovalGateway")(function* (options: {
    readonly upstreamIR: OntologyIR;
    readonly tokenPolicy: OntologyIR["policy"];
    readonly upstream: OntologyBackendService;
    readonly trustedServiceAccountCache: ReplicaService;
    readonly verifiedToken: { readonly approvalId: string };
}) {
    const { upstreamIR, tokenPolicy, upstream, trustedServiceAccountCache, verifiedToken } = options;
    const tokenIR = {
        ...upstreamIR,
        context: {
            type: Type.struct({
                fields: [
                    {
                        name: "approval",
                        displayName: "Approval",
                        type: Type.objectReference({ objectType: "PostApproval" }),
                    },
                ],
            }),
        },
        policy: tokenPolicy,
    };
    return yield* makeOntologyServer({
        kind: "cached-proxy",
        backend: upstream,
        cache: trustedServiceAccountCache,
        ir: tokenIR,
        context: { approval: verifiedToken.approvalId },
    });
});
```

Each policy `bind` hides its parameter from the public action schema and replaces
caller input on the server. Compatible defaults and predictions are rewritten to
use the binding; predictions that cannot safely use the new context are omitted.
This gateway policy is enforced in addition to the provider's own permissions.
There is no separate `clientContext` option in the native constructor.

Projected attachments and decryption require an accessible source row/property and
re-find the exact attachment ID/ciphertext in that row. Checks happen before byte or
decryption providers are called. Standalone staging/eager-upload access is not granted;
action-associated HTTP uploads use the normal authorized action path.

Owned policy bindings can serve selected objects and coalesced changes. Each read
projects the current grants. A grant change alone can remove a previously visible
row. A projected client has no access to the raw journal or speculative sessions.
Ordinary subset invalidation hints are available with `enableRealtime: true`, without row payloads.

Policy-bound routes project errors to safe normalized messages, exposed parameter
paths, and standard input constraints. Reference failures become a generic
invalid-reference issue; custom submission criteria remain hidden. Private routes
without a policy preserve the original typed errors, including causes. No separate
error-mode option is needed. An upstream connector authentication failure on a
policy-bound route becomes Unavailable for a downstream caller who cannot fix that
connector by signing in.

An action/function check authorizes its declared return value. Object grants do not
filter return values again. Affected receipt IDs are separately checked against the
base object policy: unconditional and primary-key/context-only grants can prove
visibility without a read; other rules use a policy-filtered read. Unproven IDs become
coarse type invalidations, without changing a committed action's success.

This projects stateless operations. Privileged replica-state access also exposes
outbox parameters and confirmed base, so it requires an explicitly trusted,
principal-bound source; this wrapper does not automatically secure that protocol.

## Live queries and replica sessions over RPC

The HTTP and worker transports share one `LiveQuery` RPC. A result request
requires both `Query` and `Watch` authorization. A retained request authorizes
`LiveQuery` with the document and optional client lease. A selected system
root also requires `System`. The server controls delivery limits.

```ts
import { makeOntologyServer } from "@party-stack/ontology-server";
import { makeOntologyHttpHandler } from "@party-stack/ontology-server/rpc/http";
import { Effect } from "effect";
import type { OntologyBackendService } from "@party-stack/ontology-backend";
import type { ReplicaService } from "@party-stack/ontology-replica";

// Run in the owner's Scope on a private, principal-bound transport.
// Only grant raw session access to peers trusted to read action parameters.
export const openReplicaHandler = Effect.fn("App.openReplicaHandler")(function* (
    upstream: OntologyBackendService,
    replica: ReplicaService
) {
    const server = yield* makeOntologyServer({
        kind: "replica",
        backend: upstream,
        replica,
        enableRealtime: true,
        dangerouslyAllowInternalAccess: true,
    });
    return yield* makeOntologyHttpHandler(server);
});
```

```ts
import { makeOntologyHttpClient } from "@party-stack/ontology-server/rpc/http";
import { Effect } from "effect";
import { FetchHttpClient } from "effect/http";

// Runs in the client's Scope.
export const openClient = Effect.gen(function* () {
    const client = yield* makeOntologyHttpClient({ url: "https://example.test/ontology/rpc" }).pipe(
        Effect.provide(FetchHttpClient.layer)
    );
    // makeOntologyReplica({ ir, client: Effect.succeed(client) }) composes
    // the correct replica path with normal local row and blob storage.
    return client;
});
```

The HttpClient service supplies authentication and fetch behavior. The surrounding
Scope owns transport fibers and leases. Protocol v3 uses the following two requests.

- `kind: "result"` accepts a document with optional inputs. The
  source may send keyed deltas directly. Otherwise the server registers all
  dependencies before reading and sends changed roots after invalidations.
  A projection or aggregate supplies no reusable object coverage.
- `kind: "retained"` accepts a whole-object document, a resume position and an
  optional client session and generation. Parents can include selected system
  state alongside domain objects. The first frame and updates share a stream.
  A snapshot strategy sends full replacements on that stream. A one-shot child
  uses `Read` to hold demand only through capture.

The device and server each budget their own candidate reads. A query can request an
explicit window. Discovery and query messages omit planner budgets.

Closing the consumer releases its lease. The protocol client performs one attempt.
The replica owns retry timing, credential reactivation and recovery from an expired
position. A local parent can remain reachable while its upstream connection is down.

Authorization is mandatory per operation. Sources must belong to the authenticated
principal's partition. Ordinary owned/cached-proxy delivery sends selected committed
snapshots followed by atomic patches; the replica role also transfers speculative
state and action handoff. Returned-state projection for untrusted speculative clients
remains future work. Delivery resumes from a stored acknowledged position while
history remains available; expired history requires a snapshot without discarding
pending actions. Protocol children use normal local
row/blob retention, metadata pushdown and streaming cold-cache byte reads.

## Worker transport

`./rpc/worker` uses Effect's platform worker services, without a generic service/
method envelope. Supply the browser platform Layer on each side:

```ts
import * as BrowserWorker from "@effect/platform-browser/BrowserWorker";
import { makeOntologyWorkerClient } from "@party-stack/ontology-server/rpc/worker";
import { Effect } from "effect";

// Runs in the tab's long-lived Scope.
export const connectToWorker = Effect.fn("App.connectToWorker")(function* (worker: Worker) {
    return yield* makeOntologyWorkerClient().pipe(Effect.provide(BrowserWorker.layer(() => worker)));
});
```

```ts
import * as BrowserWorkerRunner from "@effect/platform-browser/BrowserWorkerRunner";
import { serveOntologyWorker } from "@party-stack/ontology-server/rpc/worker";
import { Effect, Fiber } from "effect";
import type { OntologyRpcServerOptions } from "@party-stack/ontology-server/rpc";

// Runs in the owning worker's Scope.
export const serveWorker = Effect.fn("Worker.serve")(function* (options: {
    readonly backend: NonNullable<OntologyRpcServerOptions["backend"]>;
    readonly authorize: OntologyRpcServerOptions["authorize"];
}) {
    const { backend, authorize } = options;
    const server = yield* serveOntologyWorker({ backend, authorize, enableRealtime: true }).pipe(
        Effect.provide(BrowserWorkerRunner.layer)
    );
    yield* Fiber.join(server);
});
```

The server fiber is owned by the calling Scope. Separate port servers may also use
`BrowserWorkerRunner.layerMessagePort(port)` with the same source. Closing a client
releases its streams without closing other clients or deleting accepted work.
The client handshake has a configurable timeout; startup failure can select an
explicit fallback before constructing the tab Replica. An active Replica must not
silently switch to a new source after submitting work.

## Public API and migration

The package root exports `makeOntologyServer` and `replicaResolver`.
The `./rpc`, `./rpc/local`, `./rpc/http` and `./rpc/worker` entries expose
Effect RPC bindings. The `./http` entry supplies the framework Web handler.

Use `makeOntologyServer` for owned/proxy/cached-proxy/replica roles, and
`makeOntologyHttpClient` or `makeOntologyHttpBackend` from `./rpc/http` for HTTP
clients. Native HTTP supports NDJSON subscriptions and streaming multipart action
uploads. Worker clients use `makeOntologyWorkerClient` with their platform Layer.
Describe provides the projected IR and shared context for dynamic clients.

Effect RPC preserves the common `BackendError` schema from ontology-backend.
There is no separate RemoteOntologyError envelope or legacy JSON parser.

## Live view helpers

Connections additionally expose `.operations`: functions, full/draft action
validation, attachment creation/metadata/bytes, owner outbox controls and trace
subscriptions. Supplying a native `replica` enables its local operations; data/action
capabilities come from `backend`. They use named, schema-validated RPCs and mandatory per-call
authorization. Servers supplying a `backend` also expose authorized stateless
subset reads, action commits and optional journal reads, without session allocation.

Trace snapshots use a sliding buffer and are subscribed only while the consumer
asks for them. Attachment downloads stream metadata followed by bounded byte frames.
Describe reports attachment access/staging and decryption capabilities; a protocol
backend does not manufacture absent capabilities or staging for read-only attachments.

The HTTP binding uses the same configured Effect HttpClient for RPC and binary IO.
Standalone attachment creation sends one streamed binary POST to the mounted URL;
actions carrying new bytes send a streamed multipart POST containing the portable
action request and files associated by attachment ID. Actions without new bytes
remain ordinary RPCs. A stateless proxy can consume those file streams directly in
its native backend's applyAction, without a staging registry or disk. The last file's
EOF is withheld until the complete multipart envelope and final authorization pass,
so provider action dispatch cannot precede upload validation. Files/metadata have
explicit per-request limits. HTTP does not use the multi-call chunk upload RPC.

Worker/MessagePort bindings use ordered, acknowledged 64 KiB chunk calls beneath a
scoped response stream. This host-local upload registry is bounded and expires on
idle/total deadlines; it is not a durable resumable session. Every chunk checks its
connection and authenticated upload owner. Full authorization runs on opening and
completion, rather than on every chunk. Closing the owning stream cancels incomplete
writes. Configure attachmentTransfers.uploadOwner for custom authentication or a
form/revision-scoped identity; the default fingerprints authorization/cookie headers.
Limits live under attachmentTransfers.limits (maxBytes, maxConcurrent, maxPerOwner,
maxReservedBytes, idleTimeoutMs, maxDurationMs). HTTP uses the size/deadline settings
per request; connection/owner admission applies to the message transport's host.

Both transports call the same attachment writer and native action executor. Owned
storage accepts one-shot bytes into its final byte store before fingerprinting or
committing rows; an intermediate replica needs its local attachment storage before
accepting uploads into an outbox. Parameters/outboxes persist attachment handles,
not stream objects. Provider-specific ID mappings return in the action receipt.
The application Blob convenience and memory store have explicit buffering limits;
the streaming storage/provider paths do not assemble a whole-file Blob.

Optional `ready` gates Describe and helper requests while a worker restores its
installation. Bootstrap failures retain their typed BackendError. Neither local
data deletion nor owner release is enabled by supplying a OntologyReplica: those
require explicit `deleteLocalData` / `releaseOwner` callbacks and authorization.
Deletion acknowledgment and the optional owner-release notification are separate
so a transport failure during shutdown cannot turn an acknowledged deletion into
a reported deletion failure.

HTTP and MessagePort bindings do not schedule backend maintenance. The owned
backend's acquisition Scope owns its periodic sweep, or an external owner invokes
maintenance (the Alchemy DO resource uses its alarm). Mounting another transport
over the same backend therefore does not start another cleanup loop.

## Framework Web handlers

`@party-stack/ontology-server/http` exports `OntologyHttpServer.layer(open)` and
`toWebHandler(layer)`. The latter uses Effect's native Web-handler Layer bridge
and returns `{ handler, dispose }`. The Layer owns backend resources and
maintenance; request/response scopes own active RPC and byte streams. Abort before
response headers cancels the RPC. Dispose the owner during shutdown or HMR.

Mount `handler(request)` in TanStack Start or export it as Next.js GET/POST. The
same handler signature fits a Worker with a Worker-compatible backend; a Node
SQLite Layer itself is not portable. See the [server guide](../../apps/website/content/docs/server.mdx).
