# salesforce-client

`@party-stack/salesforce-client` is an Effect client for the Salesforce REST API: describes, SOQL,
record writes, and Flow and standard invocable actions. It sends requests through the
`HttpClient` in context and decodes every response with Schema.

```ts
import { NodeHttpClient } from "@effect/platform-node";
import { SalesforceClient } from "@party-stack/salesforce-client";
import { Effect, Layer, Redacted } from "effect";

const SalesforceLive = SalesforceClient.layer({
    instanceUrl: "https://example.my.salesforce.com",
    apiVersion: "61.0",
    accessToken: Effect.succeed(Redacted.make(process.env.SALESFORCE_ACCESS_TOKEN!)),
}).pipe(Layer.provide(NodeHttpClient.layerUndici));

const openTasks = Effect.gen(function* () {
    const salesforce = yield* SalesforceClient;
    const page = yield* salesforce.query("SELECT Id, Subject FROM Task WHERE IsClosed = false");
    return page.records;
}).pipe(Effect.provide(SalesforceLive));
```

The client doesn't run OAuth flows. Give it an `accessToken` effect, or leave that out when the
`HttpClient` authenticates requests itself: `@party-stack/salesforce-ontology`'s
`makeSalesforceConnectionClient` runs it over a connection's egress with `toHttpClient` from
`@party-stack/connect`.

## Operations

`describeGlobal`, `describeSObject`, `query` and `queryMore`, `createRecord`, `updateRecord`
and `deleteRecord`, `listFlowActions` and `listStandardActions`, `describeFlowAction` and
`describeStandardAction`, `describeInvocableActions` (Composite Batch requests of up to 25), and
`invokeFlowAction` and `invokeStandardAction`. `request` reaches any other REST path, decoding its
response with a schema you pass.

Describes and records keep the fields their schemas don't name, so `describe.keyPrefix` or a
record's custom fields are still there. Interrupting an operation cancels its request.

## Errors

Operations fail with one `SalesforceError`, whose `reason` is:

- `ApiError`: Salesforce answered with an error status. It has the `status`, Salesforce's
  `errorCode` (such as `INVALID_SESSION_ID`) and message, and the response body as `details`.
- `TransportError`: there was no response. Its `cause` is the `HttpClient`'s failure, such as a
  connection egress reporting that the connection needs signing in again.
- `InvalidResponse`: the response didn't have the expected shape.
- `InvalidConfiguration`: the instance URL or API version is unusable.

```ts
const describe = salesforce
    .describeSObject("Account")
    .pipe(
        Effect.catchReason("SalesforceError", "ApiError", (error) =>
            error.status === 404 ? Effect.succeed(undefined) : Effect.fail(error)
        )
    );
```

## Testing

`@party-stack/salesforce-client/testing` has `make`, a client with the members you give it and
every other operation dying with a message that names it, and `apiError`, `transportError` and
`invalidResponse` to fail stubs with.

## Real-org smoke test

Create a local External Client App in Salesforce Setup with:

- OAuth enabled
- Callback URL: `http://localhost:1717/oauth/callback`
- Scopes: API access, refresh token/offline access, and OpenID
- PKCE required
- Consumer secret optional (this command is a public client)

Then copy the example environment file and fill in the External Client App consumer key and
your org's My Domain URL:

```sh
cp packages/salesforce-client/.env.example packages/salesforce-client/.env
pnpm --filter @party-stack/salesforce-client smoke
```

The command opens Salesforce login in a browser and proves:

1. Authorization Code + PKCE login and secure session restoration work.
2. Global and `Task` describe calls succeed.
3. A real SOQL query against `Task` succeeds.
4. The Flow Actions endpoint is reachable, when the user has access.

The local `.env` and OAuth tokens are not committed. Tokens are persisted through the Node
runtime's secret store.

## Local demo dashboard

After the smoke test succeeds, launch the dashboard:

```sh
pnpm --filter @party-stack/salesforce-client demo
```

The command delegates to `apps/salesforce-task-manager`, opens the generated ontology through a
Salesforce backend installation, and serves `http://localhost:4173`. Dashboard reads use the
runtime `Task` and `User` collections; create, edit, delete, and drag operations use generated
ontology actions. Access tokens remain in the local process.

For changes made outside the dashboard to appear automatically, enable `Task` in Salesforce
**Setup → Change Data Capture**, then restart the demo. The local server subscribes to
`/data/TaskChangeEvent` through jsforce and forwards notifications to the browser with
Server-Sent Events. If CDC is unavailable, the dashboard remains usable with manual refresh.
