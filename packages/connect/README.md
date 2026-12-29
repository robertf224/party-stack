# Connect

**Connect’s role is saving connections and turning them into authenticated access.**
It stores service instances and saved connections as ontology objects. A
native owner acquires authenticated access from a connection, then passes that
access to an ordinary backend constructor. The same backend can be exposed over
HTTP or a worker port using the ontology server.

- **Service** identifies an integration such as Foundry or Better Auth.
- **ServiceInstance** identifies its configured deployment.
- **ServiceConnector** is the native integration for OAuth, API keys or external sessions, and authenticated egress.
- **OAuthApplication** stores a registered client configuration.
- **OAuthConnection**, **ApiKeyConnection** and **ExternalSessionConnection** store concrete saved connections. Token/key properties are encrypted at the top level; an external session stores a selector that its service must verify.
- **OAuthAuthorizationAttempt** stores the single-use PKCE workflow.

`@party-stack/connect/spec` exports the portable IR and inferred record types.
Applications can extend its definitions and policy. There is no mandatory user or
ACL schema in the core ontology.

## Hosted Connect

Install a private inventory per deployment or tenant. The package exports an
ontology implementation called `connections` and a read-only projection called
`accounts`. Use `connections` by itself or include it in
`owned(compose({ id, imports: { people, connections } }))` to keep the directory
and credentials in one authority. Keep provider code and secrets on the host.

```ts
import { connectModule } from "@party-stack/connect/server";
import { makeHost } from "@party-stack/ontology-host";
import { provide } from "@party-stack/ontology-spec";
import { eq, literal, user } from "@party-stack/ontology-spec/query/ir";
import { build } from "@party-stack/ontology-storage/module";
import { Effect } from "effect";

const { connections, providers } = provide(
    connectModule({
        manage: eq(user(), literal("installer")),
        use: literal(true), // All signed-in members can add their own accounts.
        instances: [{ id: "crm", service: crm.service, title: "CRM", instanceUrl: "https://crm.example" }],
        applications: [
            {
                id: "personal",
                title: "Member login",
                serviceInstance: "crm",
                flow: "authorization-code",
                clientId: "public-client",
                redirectUrl: "https://app.example/callback",
                refreshBeforeMs: 60_000,
            },
        ],
    }),
    {}
);

// In an Effect scope with a Platform and an owner encryption keyring.
// crm is a trusted ServiceConnector supplied by the deployment.
const openWorkspace = Effect.gen(function* () {
    const host = yield* makeHost(yield* providers({ services: [crm] }));
    yield* host.deploy("workspace", build(connections), { user: "installer" });
    const workspace = yield* host.bind("workspace", connections.ontology);
    return yield* workspace.get({ user: authenticatedUserId });
});
```

Derive the caller from authenticated application state. This implementation uses
string user IDs. Anonymous access stays closed even when the containing ontology
allows anonymous signup. Each saved account has a local owner distinct from the
identity returned by the provider. Members see their own accounts. Administrators
can register services, use service credentials and manage all accounts. Neither
view exposes ciphertext, session selectors or authorization attempts. Restrict
registrations and connector destinations to trusted services. A registration is
created once. Changing a registration requires an explicit migration or a new ID.

The installer creates two managed subscription handles. One runs expiry cleanup
every ten minutes. The other starts a renewal workflow when an active account
reaches its renewal time. Set `refreshBeforeMs` per application to opt in. The lead
time is capped at half the token lifetime. The workflow runs under the installer's
user ID and checks current permissions. Removing a directory account revokes that
user's access when the directory supplies the authority's user reference. Review
workflow status through the module's `activity` export. Each user sees only their own runs. A lost token exchange
response can require a new sign-in. The workflow records only the connection,
application and selected expiry, never the tokens.

### Let code use a saved account

Declare the destination, allowed methods and path once. The release contains the
binding. The trusted host uses the same declaration to cap the driver and pin
the service's HTTPS origin. A narrower grant can be deployed later. The host
rejects a wider one until the provider approves that change. Each driver lives
in the credential owner's scope.

```ts
const instance = { id: "crm", service: crm.service, title: "CRM", instanceUrl: "https://crm.example" };
const { connections, providers } = provide(
    connectModule({
        manage: eq(user(), literal("installer")),
        use: literal(true),
        instances: [instance],
        egress: {
            contacts: {
                objectType: "ApiKeyConnection",
                serviceInstance: instance.id,
                version: "1",
                pathPrefix: "/api",
                methods: ["GET"],
            },
        },
    }),
    {}
);

const release = build(connections);
const deployContacts = Effect.gen(function* () {
    const host = yield* makeHost(yield* providers({ services: [crm] }));
    yield* host.deploy("contacts", release, { user: "installer" });
    return yield* host.bind("contacts", connections.ontology);
});
```

A signed-in member can run `connectApiKey` for the configured instance. An
administrator can then invoke `setApiKeyAccess` with
`{ connection: connectionId, access: { contacts: { egress: "contacts" } } }`.
The owner can query `ApiKeyConnection.access` and open `access.contacts`
through `ontology.egress.open`. The metadata projection excludes these grants.
Administrator access to account metadata alone never grants use of a
member's credential.

`setOAuthAccess`, `setApiKeyAccess` and `setExternalSessionAccess` appear
only for types with declared destinations. Each replaces the approved set.
Pass `access: {}` to revoke all access for that connection. The host checks
visibility and request bounds on every use, including through an open client.
A new login or replacement key needs approval again. A routine token rotation
keeps its existing grants.

## Native owner

`makeConnectManager` requires an Effect `Runtime` and `Scope`. Runtime supplies Tables and
encryption keys; a persistent browser runtime must opt into persistent key storage.
`ConnectManager.layer(options)` provides the same service through an Effect Layer.

```ts
import { makeConnectManager } from "@party-stack/connect";
import { makeFoundryBackend, makeFoundryServiceConnector } from "@party-stack/foundry-ontology";
import { Runtime } from "@party-stack/runtime";
import { Effect } from "effect";
import type { OntologyIR } from "@party-stack/ontology-spec";

// Requires Runtime and Scope.
export const openFoundryBackend = Effect.fn("App.openFoundryBackend")(function* (options: {
    readonly clientId: string;
    readonly redirectUrl: string;
    readonly connectionId: string;
    readonly ontologyId: string;
    readonly ir: OntologyIR;
}) {
    const { clientId, redirectUrl, connectionId, ontologyId, ir } = options;
    const connect = yield* makeConnectManager({
        services: [
            {
                connector: makeFoundryServiceConnector(),
                instances: [
                    {
                        id: "foundry",
                        instanceUrl: "https://example.palantirfoundry.com",
                        OAuthApplications: [
                            {
                                id: "app",
                                clientId,
                                redirectUrl,
                                scopes: ["api:use-ontologies-read", "offline_access"],
                            },
                        ],
                    },
                ],
            },
        ],
    });
    yield* (yield* Runtime).scheduler.start;
    const access = yield* connect.connections.acquire({ objectType: "OAuthConnection", id: connectionId });
    return yield* makeFoundryBackend({
        baseUrl: access.serviceInstance.instanceUrl,
        ontologyId,
        ir,
        context: { userId: access.userId },
        egress: access.egress,
    });
});
```

The manager holds scoped authenticated I/O, watches credential changes and
releases sockets/requests when their owner closes. Each outgoing request uses the
current credential. A response using old credentials cannot pause a newer login.
It does not persist a second connection inventory.

OAuth access tokens are renewed a minute before they expire. When a service still
rejects one (a connector reports it as `Unauthenticated`, for example through
`withHttpAuthenticationErrors`), Connect renews it once, however many requests were
rejected, and sends a request without a body again. A request with a body fails with
a retryable error after the renewal, for the outbox or sync to retry. If the
credential cannot be renewed, the connection moves to `needs-auth`. Connectors never
refresh credentials themselves.

`access.egress` is the connection's raw way out: web-standard `fetch` and `createWebSocket`,
in Effect. SDKs that want Promises take them through `toWebEgress`, and Effect clients that
take an `HttpClient` run on `toHttpClient(access.egress)`:

```ts
const salesforce =
    yield *
    SalesforceClient.make({ instanceUrl, apiVersion }).pipe(
        Effect.provideService(HttpClient.HttpClient, toHttpClient(access.egress))
    );
```

An egress failure, such as a connection that needs authentication, is the cause of the
`HttpClient`'s `TransportError`.

Pass `access.authentication` to the replica that syncs the connection. Besides the
connection state, it can renew a credential that a source rejects after egress has
returned, such as a websocket closed when its token expires.

Only an instance URL and each OAuth application's client configuration are required.
Instance IDs default to a stable service + canonical URL key; application IDs default
to instance ID + client ID. Titles default to the connector's display name, and flow
defaults to `authorization-code`. Explicit IDs/titles/flow override those defaults.
The example keeps `app` as an explicit ID because its tab sign-in helper selects it.
Changing titles or reordering configuration does not change derived identities.

`OAuthApplications` contains per-application `scopes`. If omitted, the manager uses
the connector's `defaultOAuthScopes`; an explicit empty array requests no scopes.
Resolved configuration is persisted as ordinary ServiceInstance/OAuthApplication
records and exposed through the inventory policy without client secrets.

CLI/provider bootstrap can use `acquireConfiguredConnection({ manager,
serviceInstanceId, oauth, userId, browserAuthentication })`. It reuses a saved
account or runs the configured OAuth flow, then calls the same
`manager.connections.acquire`. API-key bootstrap supplies `apiKey` instead of
`oauth`. No separate CLI connection manager or credential inventory is created.

`makeAuthenticationClient({ backend, browserAuthentication })` provides Effect-native
commands and inventory queries. `createAuthenticationClient` is its Promise SDK facade.

`makeConnectBackend` installs the private Connect module on an existing runtime
with caller-supplied encrypted values. Its `store` is trusted native persistence.
`backend` serves reads and actions. Use `makeConnectStore` only when importing
an older standalone inventory. Close that owner before installing the module.

## Serve and use it

Mount `connect.backend` as a named ontology on the normal ontology server. For
trusted local tabs, `connectPublicOntologyIR` allows inventory reads and explicit
authentication actions while excluding token properties and PKCE attempts.
Network servers must also scope that policy to their authenticated callers.

Select `"connect"` through `httpClient` or `workerClient`. No separate installation
protocol or authentication-method proxy is needed. Browser SDK commands live in
`@party-stack/ontology/authentication`:

```ts
const authentication = await createAuthenticationClient({
    client: workerClient(spawn, { ontology: "connect" }),
    runtime,
});
const oauth = authentication.oauth({ applicationId: "app", redirectUrl });
const signedIn = await oauth.signIn({ browserPresentation: "popup" });
const saved = await authentication.connections();
await authentication.signOut(signedIn);
await authentication.forget(signedIn);
```

The popup remains in the tab. `beginAuthorization` persists PKCE state;
`completeAuthorization` claims the attempt, performs the remote exchange, then
commits encrypted credentials. It checks state, callback location, expiry and
single-use consumption. An optional trusted `principalId` binds a server-hosted
attempt to its initiating caller. These workflow actions execute directly rather
than through an optimistic outbox.

Better Auth sign-in uses its normal tab SDK. `attachExternalSession` asks the
registered service connector to verify the actual session before saving its
selector. The resulting connection acquires a normal backend in the same way as
an OAuth connection. Neither variant requires forwarding a generic SDK over RPC.

Read inventory reactively using the ordinary Connect ontology and the
`authenticationQuery` builder from `@party-stack/ontology/authentication`.

## Egress through a saved connection

Use `connectEgress` from `@party-stack/connect/server` when a hosted
function needs authenticated HTTP for a readable saved account. Extend the
appropriate Connect object type with `egress: s.egressReference("saved")`.
Store `{ egress: "saved" }` in that property for eligible rows. Keep credential
fields private and control access to the property through the inventory policy.

```ts
import { connectEgress } from "@party-stack/connect/server";

const directory = connectEgress({
    version: "1",
    instance: { id: "work", service: "directory", instanceUrl: "https://directory.example" },
    source: { objectType: "ExternalSessionConnection", property: "egress" },
    resolve: ({ deployment, partition, principal }) => inventories.resolve(deployment, partition, principal),
});
```

Register the driver under `makeHost({ egress: { directory } })`. Bind
`saved` to `egress("directory", { pathPrefix: "/api" })` on the
inventory module. Use the same trusted inventory resolver for the backend and
the egress driver. The resolver returns a scoped Connect manager. The
connection key only selects a record within that manager, and the service
login can differ from the application's user ID. Bump the version if the
routing or connector implementation changes.

Import the inventory and expose the egress property through its policy only
for approved accounts. All trusted handlers with that view can use the
property. Only the issuing inventory binds the provider.
To use the connector's WebSocket support, enable `webSocket: true` on the
binding as well. The account remains subject to the inventory's policy and
Connect checks the stored account, credential and expiry on send and around
each receive. A rotation that races the handshake invalidates the old socket
even if the account watch has not reported the change yet.

The handler opens the visible property with `inventory.egress.open(row.egress)`.
The credential owner checks the account and pinned service instance at request
time. Credential rotation stays inside Connect. The
[full example](../ontology/src/connectEgress.test.ts) exercises two
inventories using the same connection ID, direct reads and a cached proxy.

## Maintenance and local data

The host calls `yield* runtime.scheduler.start` after installing its managers and other
deadline sources. Each manager's storage registers GC for its journal and delivery metadata.
Close the manager's scope before reopening the same namespace on that runtime.

The device and hosted modules both install private `ConnectTask` objects.
On device, four indexed queries track the next PKCE, refresh token, exchange lease
and API key deadlines. A matching entry calls `expireCredentials` once per wake,
processing up to 100 entries before yielding to other sources. Each inventory
has its own durable registrations and shares the runtime alarm. Set
`startMaintenance: false` if the host already handles expiry. Run
`manager.connect.collectExpired()` for credentials alone or `manager.maintenance.run`
for a manual pass over both credentials and storage. `maintenance.intervalMs`
only controls storage cleanup.

Opt into proactive renewal with `autoRefresh: { beforeExpiryMs: 60_000 }`. A short
grant renews halfway through its remaining lifetime. The owner checks the application
and selected expiry again before contacting the provider. A user sign-in or manual
renewal can supersede a queued attempt. Machine credentials can retry transient
failures. If a rotating refresh token may already have been exchanged, unattended
renewal stops. Verify that account or ask the user to reconnect before a manual
exchange.

The same `renewConnection` workflow runs in both installations. The device
owner can query `manager.activity` for `WorkflowRun` status, attempt count
and next wake. The account inventory stays separate from that projection.
During upgrade the module transfers queued retry deadlines in the same
transaction that retires the old consumer. Terminal exchanges stay stopped.
The subscription saves no credential values. Background availability depends
on the runtime's alarm guarantee.

`authentication.signOut(account)` invokes the ordinary Connect disconnect actions;
`authentication.forget(account)` removes the saved row as well. Both use
`AccountRef`: `{ kind: "oauth" | "api-key" | "external-session", id }`. Sign-in and
inventory results include this shape. Native backend acquisition retains
`ConnectionRef` with `{ objectType, id }`.

Signing out detaches credentials and attempts remote revocation. Forgetting also
clears the account's OAuth attempts and application reference. Revocation failure
is reported after the local change commits and cannot restore credentials. Neither operation will
delete the application's cached objects or pending actions. A [replica host](../ontology-host/README.md)
keeps a persistent partition inventory so `replicas.forget(name)` still works
after credentials expire.

For a private SharedWorker, `connectDeviceRoute(manager)` returns its route binding:

```ts
import { ConnectManager, connectDeviceRoute } from "@party-stack/connect";
import { makeOntologyServer } from "@party-stack/ontology-server";
import { Effect } from "effect";

export const openDeviceServer = Effect.gen(function* () {
    const manager = yield* ConnectManager;
    return yield* makeOntologyServer({
        enableRealtime: true,
        routes: { connect: connectDeviceRoute(manager) },
    });
});
```

This convenience uses `connectPublicOntologyIR`, the device-local inventory policy.
It does not isolate accounts between network callers. Public Connect deployments
must supply their own authenticated context and caller-specific policy.
Forget and disconnect actions use ordinary owned receipts. If a reply is lost,
retry with the same invocation ID during the receipt window. A new command after
account deletion can fail reference validation. Remote logout is best effort
after commit and receipt replay never repeats it.

## OAuth workflow transactions

OAuth completion claims the saved attempt in a transaction, exchanges the code
outside the transaction, then commits encrypted credentials in a second
transaction. Refresh uses the same sequence. A late response cannot overwrite a
new login or revive a disconnected account. For hosted renewals, the durable
workflow invokes the provider with the selected application and expiry. The
credential owner skips stale selections and fences simultaneous exchanges.

The remote exchange cannot be rolled back with local storage. Execute interactive
authentication commands directly. Keep single-use codes, API keys and tokens out
of optimistic outboxes and ordinary automatic action replay. When a provider
might have rotated a refresh token, unattended renewal stops for review.
