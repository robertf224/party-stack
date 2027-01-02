# salesforce-ontology

Salesforce service integration, metadata, and ontology backends.

## Hosted forms

An installed module can expose each Salesforce account as an ontology. Give
the adapter an approved HTTP handle from Connect. Restrict the issuer’s grant to
`GET` and `POST` under `/services/data/v65.0`. Both the form and the adapter
accept that grant through `s.egressReference()`. The adapter discovers the selected
objects and actions when the account is opened.

```ts
import { schema as s } from "@party-stack/ontology-spec";
import { adapter } from "@party-stack/ontology/module";
import { makeSalesforceAdapter } from "@party-stack/salesforce-ontology/connect";
import { Effect } from "effect";

const crm = adapter(
    "crm",
    ({ env, egress, context }) =>
        Effect.gen(function* () {
            return yield* makeSalesforceAdapter({
                instanceUrl: "https://org.example.my.salesforce.com",
                apiVersion: "65.0",
                egress: yield* egress.open(env.api),
                context,
                select: {
                    objectTypeNames: ["Lead"],
                    actionTypeNames: ["createLead"],
                    functionNames: [],
                },
                crudActionTypes: [{ objectType: "Lead", operations: ["create"] }],
                maxConcurrentRequests: 4,
            });
        }),
    { imports: { api: s.egressReference() } }
);
```

Use `provide(app, { crm })` before bundling the deployment. In an owned
action, `createOntology(crm, { api })` takes the handle from an authorized
`OAuthConnection.access` property. Save the result in an
`s.ontologyReference()` field. The form can open the saved reference
to query `Lead` or apply `createLead`. It never receives an OAuth token.

The connector can also ship after the form. Declare the allowed inputs
when building the form and supply a separate, reviewed adapter release
when connecting an account.

```ts
import { schema as s } from "@party-stack/ontology-spec";
import { instantiate, lookup } from "@party-stack/ontology-spec/program";
import { moduleSignature } from "@party-stack/ontology/module";

const crm = moduleSignature({
    imports: { api: s.egressReference() },
    exports: { crm: s.ontologyReference() },
});
const connector = { id: s.string(), deployment: s.moduleReference(crm) };

// Supply { crm } to provide. Inside the action's program,
// connectorRef identifies an installer-approved Connector object.
const { crm: data } = instantiate(lookup(connectorRef).deployment, { api });
```

The [Worker integration test](../durable-object-runtime/test/salesforce.test.ts)
deploys [the forms](../durable-object-runtime/test/isolatedSalesforce.ts),
then approves [a separate adapter package](../durable-object-runtime/test/isolatedSalesforceAdapter.ts)
for the `crm` slot. Its receipt identifies the deployed adapter by name,
release digest and generation. An administrator registers those three
fields on the connector. Members see the connector name and choose an
account. The action can read the selected implementation through its policy.

The personal form opens the current user's target after OAuth sign-in.
The shared form selects the service account's target. Connect authorizes
each grant separately, and each caller has a separate local view. An
absent personal account requires login. The test exercises the callback
and submission in a local Worker against a simulated Salesforce API.

For a direct replica, `makeSalesforceAdapter` returns the same dynamic
`definition` and `backend` factory. They share request slots. The connection
also bounds concurrent HTTP requests when a single read needs many describes.

## Saved connections and native backends

```ts
import { makeConnectManager } from "@party-stack/connect";
import { Runtime } from "@party-stack/runtime";
import { makeSalesforceServiceConnector } from "@party-stack/salesforce-ontology";
import { makeSalesforceBackend } from "@party-stack/salesforce-ontology/connect";
import { Effect } from "effect";
import type { OntologyIR } from "@party-stack/ontology-spec";

export const openSalesforceBackend = Effect.fn("App.openSalesforceBackend")(function* (options: {
    readonly loginUrl: string;
    readonly instanceUrl: string;
    readonly clientId: string;
    readonly redirectUrl: string;
    readonly connectionId: string;
    readonly generatedOntology: OntologyIR;
}) {
    const { loginUrl, instanceUrl, clientId, redirectUrl, connectionId, generatedOntology } = options;
    const connect = yield* makeConnectManager({
        services: [
            {
                connector: makeSalesforceServiceConnector({ loginUrl }),
                instances: [
                    {
                        id: "salesforce",
                        title: "Salesforce",
                        instanceUrl,
                        OAuthApplications: [
                            {
                                id: clientId,
                                title: "My app",
                                clientId,
                                redirectUrl,
                                flow: "authorization-code",
                            },
                        ],
                    },
                ],
            },
        ],
    });
    yield* (yield* Runtime).scheduler.start;
    const access = yield* connect.connections.acquire({
        objectType: "OAuthConnection",
        id: connectionId,
    });
    return yield* makeSalesforceBackend({
        instanceUrl: access.serviceInstance.instanceUrl,
        apiVersion: "65.0",
        egress: access.egress,
        ir: generatedOntology,
        context: { user: access.userId },
    });
});
```

`makeConnectManager` requires `Runtime` and `Scope`. It owns the saved connection
inventory, credential refresh and maintenance. Acquiring a connection creates
scoped authenticated I/O. Each request reads current credentials. A 401 is
reported to Connect, which renews the token once and retries the request.

Mount the public Connect ontology on `makeOntologyServer`, then use
`createAuthenticationClient(...).oauth(...).signIn()` from a browser event handler.
Serve acquired data backends through other routes on the same server. The
Salesforce task manager uses that arrangement in a SharedWorker.

## Pull configuration

Consumer projects can export a standard Party Stack pull configuration:

```ts
import { createSalesforceOntologyPullConfig } from "@party-stack/salesforce-ontology/config";

export default createSalesforceOntologyPullConfig({
    instanceUrl,
    apiVersion: "65.0",
    ontologyId: "salesforce:task-manager",
    objectTypeNames: ["Task", "User"],
    flowActionTypeNames: ["Create_Task_Flow"],
    standardActionTypeNames: ["confirmSalesMeeting"],
    standardFunctionNames: ["getAvailableMeetingTimes"],
    crudActionTypes: [
        {
            objectType: "Task",
            operations: ["create", "update", "delete"],
        },
    ],
    connection: {
        oauth: {
            clientId,
            redirectUrl,
        },
    },
});
```

Running `ontology pull` acquires the native Salesforce metadata backend and emits
`src/ontology/ontology.ts`. It uses the same Connect manager and acquires only authenticated metadata I/O; it does not open a data replica or UI collection.

See `apps/salesforce-task-manager` for a real-org example.

## Metadata backend

`makeSalesforceMetadataBackend({ instanceUrl, apiVersion, egress, ...options })`
from the `connect` export acquires metadata directly. The lower-level adapter
constructors remain available for callers supplying their own Salesforce client.

Unscoped discovery can describe the entire catalog. Use a selection for
a form that needs only a few objects. Exact name filters narrow the describe
requests. A metadata document shares each sObject describe across fields,
links and CRUD actions. The next read sees updated definitions and permissions.
An authentication error, throttled request or failed service cannot establish
empty coverage.

## Scope

- sObject describe → object/link metadata
- Active autolaunched Flows → action metadata and invocation
- Standard invocable actions → actions or explicitly classified functions
- Describe-backed sObject CRUD actions
- SOQL-backed object queries
- No CDC live sync, Files attachments, or Apex actions in this slice
