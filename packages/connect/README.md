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

`connectModule` is a module with a single set of typed imports. A registry can publish `connectModule.ir` as JSON. An installation UI can inspect the service and application forms, policy expressions and named egress grants without running the builder. Use `checkModuleInputs(ir, values)` from `@party-stack/ontology-storage/module` to validate edits. The trusted builder supplies these imports with `provide(connectModule, values)` and checks relationships such as which service owns each grant. Review the concrete network destinations in `host.plan` before deploying. Supply secrets separately through encrypted action parameters.

Each installation exports `connections`, a public account projection, an activity projection and an HTTP callback router. The release contains the OAuth implementation, registration data, actions, subscriptions and renewal workflow. Supply an encrypted-values keyring in the platform, a platform JavaScript executor, authenticated installation and a plain HTTPS transport. No host callback receives the credential store.

Include `egressAuthority(origin, { methods: ["GET", "POST"] })` from
`@party-stack/ontology-spec` in `Platform.egress.allow` for a service that
issues stored account grants. Include only the verbs and paths the installation
needs. A plain HTTPS origin in the same list allows direct calls such as
token exchange without permitting issuance.

### Share a service account and keep personal logins private

Suppose a form accepts a new lead. The visitor submits the form to your application. Only the form service can call the chosen Salesforce endpoint. A team member who signs into Salesforce separately has a personal account with a different grant.

```ts
import { connectModule } from "@party-stack/connect/server";
import { makeHost } from "@party-stack/ontology-host";
import { provide } from "@party-stack/ontology-spec";
import { eq, literal, user } from "@party-stack/ontology-spec/query/ir";
import { build } from "@party-stack/ontology-storage/module";
import { Platform } from "@party-stack/runtime";
import { Effect } from "effect";

const origin = "https://example.my.salesforce.com";
const { connections, callbackRouter, activity } = provide(connectModule, {
    manage: eq(user(), literal("operator")),
    use: eq(user(), literal("member")),
    useShared: eq(user(), literal("forms")),
    egress: {
        submit: {
            serviceInstance: "org",
            objectType: "OAuthConnection",
            methods: ["POST"],
            pathPrefix: "/services/data/v65.0/sobjects/Lead",
        },
    },
    serviceUser: "connect",
    instances: [
        {
            id: "org",
            service: "salesforce",
            title: "CRM",
            instanceUrl: origin,
            oauth: {
                token: "/services/oauth2/token",
                authentication: "client_secret_post",
            },
        },
    ],
    applications: [
        {
            id: "intake",
            title: "Lead intake",
            serviceInstance: "org",
            clientId: consumerKey,
            flow: "client-credentials",
        },
    ],
});

const platform = Platform.layer(runtimeLayer, { executor, egress: { allow: [origin] } });
const install = Effect.gen(function* () {
    const host = yield* makeHost({ installation });
    yield* host.deploy("crm", build(connections), { credential: installRequest });
    return yield* host.bind("crm", connections.ontology);
});
```

Provide `platform` around the entire serving scope, including calls through the binding. The runtime supplies encrypted storage and `executor` supplies isolated code execution. For a trusted, locally built release on Node without an isolated executor, pass `loadJavaScript: loadTrustedJavaScript` from `@party-stack/ontology-host/node`. That loader executes code in the host process. Never use it for untrusted modules.

The [installation policy](../ontology-host/README.md) must authenticate `installRequest` as `connect` and permit this deployment. Use authenticated application identities when calling `get` on the returned binding. The service user is an ordinary ID. A composed directory can additionally require an active account. The platform must approve the exact HTTPS origin. For a custom transport supply a versioned `fetch(request)` Effect on the platform. Preserve the host-created Request including its abort signal and redirect policy. Never log the authorization header or token endpoint body.

Configure the [Salesforce External Client App](https://help.salesforce.com/s/articleView?id=sf.meta_configure_client_credentials_flow_for_external_client_apps.htm&language=en_US) with a limited integration user. Use the org's [My Domain token endpoint](https://help.salesforce.com/s/articleView?id=sf.remoteaccess_oauth_client_credentials_flow.htm&language=en_US&type=5) and configure scopes on the app. Leave `scopes` out of the machine registration. The sample grants one method under one path. Choose an API version supported by the org.

Use an authenticated operator's SDK view to provision the secret. The online `encrypt` call returns an opaque value bound to the user, action and parameter. Use a protected channel to the authority. Only the resulting handle goes into a queued action or its receipt.

```ts
const clientSecret = await operator.encrypt("configureOAuthSecret", "clientSecret", secret);
await operator.actions.configureOAuthSecret({ applicationId: "intake", clientSecret });
const { result } = await operator.actions.connectClientCredentials({ applicationId: "intake" });
await operator.actions.setOAuthAccess({ connection: result.connectionId, allow: ["submit"] });
```

`useShared` controls access to active machine logins. It defaults to `manage`. Access also requires per-account approval. Save the returned connection ID in the form's trusted configuration. Select that exact account as the forms service and open its approved reference inside trusted code. The SDK infers the available actions and slot names from the module declaration.

```ts
import { eq as equal, queryBuilder } from "@party-stack/ontology-spec/query";

const [account] = await ontology.query(
    queryBuilder<typeof connections.ontology.Type>()
        .from({ o: "OAuthConnection" })
        .where(({ o }) => equal(o.id, approvedConnectionId))
        .select(({ o }) => ({ access: o.access }))
);
const grant = account?.access?.submit;
if (!grant) throw new Error("The form has no approved Salesforce connection.");
const crm = await ontology.egress.open(grant);
const response = await crm.fetch("/services/data/v65.0/sobjects/Lead", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ LastName: lastName, Company: company }),
});
```

The [Salesforce adapter test](../salesforce-ontology/src/hosted.test.ts) exercises a full query and submission using an opened grant. Each approval issues a fresh reference for every allowed slot. Read it from the account's `access` property. Token renewal preserves these references. Replacing a login clears its approvals. `setOAuthAccess({ connection, allow: [] })` stops further use, including by already-open clients. Reapproving the same slot leaves old references unusable. A rejected GET or HEAD can be retried once after renewal. Writes require a new explicit attempt.

When several requests encounter an expired token, one exchange claims the connection. Other callers wait for the saved credential to change, then recheck their own access. They never receive the exchange owner's token directly. If the issuer cannot establish that a replacement was committed, the other requests fail. An interrupted exchange with a rotating refresh token can require reconnection.

### Share an API key

For a service with an `apiKey.identity` endpoint, declare an egress slot for `ApiKeyConnection` and set `useShared` to the policy for its consumers. An operator with `manage` permission can create a service-owned key, then approve that slot.

```ts
const apiKey = await operator.encrypt("connectApiKey", "apiKey", key);
const { result } = await operator.actions.connectApiKey({
    serviceInstanceId: "directory",
    apiKey,
    shared: true,
});
await operator.actions.setApiKeyAccess({ connection: result.connectionId, allow: ["lookup"] });
```

Omit `shared` to store a personal key. An existing personal key stays private even if the same upstream account is used for both. Replacing the shared key clears approvals. Send an empty `allow` list to revoke access.

### Connect a personal account

For an interactive provider, declare `oauth.authorize`, `oauth.token` and `oauth.identity` on the instance. The identity path returns an account ID (`sub` by default). Register an `authorization-code` application with a fixed `redirectUrl`, and provision its client secret if the provider requires one. Mount the module's `callbackRouter` under that callback prefix and resolve the actual application session on each request.

```ts
const { result } = await member.actions.beginAuthorization({
    applicationId: "personal",
    redirectUrl: "https://app.example/connect/callback",
});
```

Redirect the member to the returned authorization URL. The callback checks the saved attempt, redirect and authenticated caller, exchanges the code with PKCE and returns the connection ID. Two members can connect the same external account independently. `useShared` never shares their sessions. Give code access to personal accounts explicitly with `setOAuthAccess` and the corresponding approved slot. A registered API key or external session uses `connectApiKey` or `attachExternalSession` with a sealed `apiKey` or `sessionId` input.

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

## Use an account from another module

Import the projected inventory from the deployed Connect module. The host
authenticates the caller and the inventory policy selects the visible
account fields. A service using only account names can take a projection
that omits `access`. A function using an approved account opens its grant.

```ts
const accounts = await ontology.open(env.accounts);
const [account] = await accounts.query(myAccounts);
if (!account?.access?.saved) throw new Error("No approved account");
const remote = await accounts.egress.open(account.access.saved);
return (await remote.fetch("/api/me")).text();
```

The platform passes the signed request to the selected origin. Only Connect
reads the credential. For live updates, allow `webSocket: true` on both the
account's grant and the platform, and supply `createWebSocket` on the platform.
The default handshake uses the HTTPS Authorization header. For a service
such as Foundry, set `webSocketAuthentication: "bearer-subprotocol"` on the
reviewed service instance. The credential travels in the subprotocol during
upgrade. Application code receives only a channel for sending and receiving data.
Connect checks the stored account, credential version and expiry during the
handshake, before sending and on both sides of a receive. A fresh login
requires a new approval even if the account ID stays the same.

The [integration tests](../ontology/src/connectEgress.test.ts) cover two
tenants using the same connection ID, an imported adapter, projected views,
a cached proxy, and revocation during the handshake or a pending receive.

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
