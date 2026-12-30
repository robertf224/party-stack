# @party-stack/ontology-host

Build a complete application, deploy it once, and give the server a binding to
the root ontology. A binding opens a caller's view. From there, the same
`open(reference)` operation follows a reference on a row or a
private dependency supplied to a handler.

## One deployment, many documents

Each team gets a library deployment. Each entry holds a reference to an
editor. The entry's action creates an ID. The first open starts the editor.
Here all members of a tenant can read and edit its documents. The
[policy example](src/references.test.ts) restricts rows by owner.

```ts
import { makeHost } from "@party-stack/ontology-host";
import { implementation, provide, schema as s, type OntologyReference } from "@party-stack/ontology-spec";
import { createOntology } from "@party-stack/ontology-spec/program";
import { field, selectField, sub } from "@party-stack/ontology-spec/query/ir";
import { build } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect } from "effect";

const fields = { id: s.string(), text: s.string() };
const editor = s.ontology({
    id: "editor",
    objectTypes: { Line: s.objectType({ primaryKey: "id", properties: fields }) },
    actionTypes: ({ createObject }) => ({
        append: s.actionType({
            parameters: fields,
            program: (values) => [createObject("Line", values)],
        }),
    }),
});
const library = s.ontology({
    id: "library",
    user: s.string(),
    objectTypes: {
        Entry: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), draft: s.ontologyReference(editor) },
        }),
    },
    actionTypes: ({ createObject }) => ({
        add: s.actionType({
            parameters: { id: s.string() },
            program: ({ id }) => [createObject("Entry", { id, draft: createOntology(editor) })],
        }),
    }),
});

const app = provide(implementation(library), {
    editor: implementation(editor, { version: "1.0.0" }),
});
const graph = build(app);

const program = Effect.gen(function* () {
    const host = yield* makeHost();
    yield* host.deploy("books", graph, { expected: null });
    const books = yield* host.bind("books", library);

    // In a server, supply these values from a verified session.
    const view = yield* books.get({ user: "sam" });
    yield* view.backend.applyAction({ name: "add", id: "create-1", parameters: { id: "intro" } });
    const { entries } = yield* view.backend.query({
        select: [
            sub("entries", {
                from: { source: { objectType: "Entry" }, binding: "e" },
                select: [selectField("draft", field("e", "draft"))],
            }),
        ],
    });
    const [entry] = entries as { draft: OntologyReference<"editor"> }[];
    const draft = yield* view.open(entry!.draft);
    return yield* draft.backend.applyAction({
        name: "append",
        id: "write-1",
        parameters: { id: "line-1", text: "Hello" },
    });
});

await Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(Platform.layer(MemoryRuntime.layer))));
```

The server authenticates the caller before `get`. Never copy a caller's identity
from query arguments or a route parameter. The host checks the context shape
and applies ontology policies within the public exports. Without a policy, a
caller with access to the instance gets its exported surface. The source row
and property must remain readable for the lifetime of the opened view. A copied
reference on another row grants a separate path to the same instance. A guessed
ID grants nothing.

One deployment has one root authority. Following a stored reference adds the
target instance ID to the address. A fixed import stays within its enclosing
address. Changing claims cannot select a different tenant or document.

A directory can hold a workspace reference on each tenant row. Query it under
the verified hostname, then call `directory.open(row.workspace)`. Its editors
inherit that address. The [catalog test](../ontology/src/catalog.test.ts)
exercises two tenants and a shared device, including anonymous access to login
methods. Pass a verified `user` to `get` for an authenticated account. The host
keeps that account private unless the ontology declares a `user` field.

A device scopes storage to the account and instance. Keep `user` stable and
unique within a source. Strings and integer keys are supported. An omitted
account uses the anonymous store. When claims change, reopening invalidates
previously visible rows and coverage while keeping the same account's pending
writes. A retry under changed claims acknowledges an already committed write
without returning its prior result.

Keep the host's scope open while serving. Open a shorter scope for each request
or stream. A released view rejects further use. The local host retains idle
instances for 60 seconds by default. A memory runtime loses data on release.
Use persistent storage for durable deployments.

## Scheduled actions

A subscription belongs to a property on an object. Create that object through
an authorized action or declare it in the module's `objects`. The host uses
the same actions for installation and ordinary writes. For example, the
[maintenance module](../ontology-subscriptions/README.md#define-the-owner)
declares a `Job` with a ten-minute timer.

```ts
const host =
    yield *
    makeHost({
        installation: {
            // Use the control plane's existing login, independent of the module.
            authenticate: (request: Request) => sessions.verify(request),
            authorize: (user, plan, operation) => catalog.canInstall(user, plan, operation),
        },
    });
const plan = yield * host.plan("support", build(app), { credential: reviewRequest });
yield * host.deploy(plan, { credential: approvalRequest });
```

The verifier returns a durable user ID or undefined. The policy reviews the
exact target, release and outbound grants. It runs before code loads and again
at activation, so check permission without side effects. Use a separate control
plane for this check. Opening the installation under review can deadlock its
exclusive activation. A plan carries no credentials. Only the reviewer can
apply it. The host can also plan and install in one call with
`yield* host.deploy("support", build(app), { credential: request })`.

Keep the host itself private to trusted deployment code. A host without
`installation` supports local bootstrap without an installer identity. It
rejects credentials, caller-supplied IDs and installs that need an owner.

The installer owns subscriptions created by the module. A subscription
created through a later action belongs to the user who ran that action.
An anonymous caller cannot create one. The host retains the verified ID
even when the ontology omits `user`. For membership-based grants,
declare `user` as an object reference and query current membership in policy.

The request must be allowed to register the subscription. The host checks
the definition against both the request's view and the creator's durable
view. The latter supplies the initial membership and every subsequent read.
A narrower session therefore cannot turn an existing row into a new entry.
Background work receives only the verified account ID. Any request inputs
in `context` must be optional in an ontology with background work. For an
owned ontology with an object reference in `user`, the account must still
exist at admission and during each authorized read and write. For a scalar
ID, express suspension or membership in the policy itself. Changes to
those rows can wake a maintained query.

Use a persistent runtime for unattended work. A deployment guard fences
old executors after a release changes. The host checks the migrated owners
before restoring pending work. Deleting the owner retires its subscription.
An incompatible definition stays dormant until replaced or compatible again.

## Workflows

An action can acknowledge a durable run. Give it the return type
`workflowRun()` (a record with a string `runId`) and implement it in
the module. Here `process`, `assign` and `archive` each accept `{ ticket }`.
`process` gets its parameter types from the action declaration.

```ts
import { implementation } from "@party-stack/ontology-spec";
import { and, eq } from "@party-stack/ontology-spec/query";
import { workflows } from "@party-stack/workflows";

const jobs = workflows();
const support = implementation(ontology, {
    actionTypes: {
        process: jobs.workflow(({ query, parameters, applyAction, waitFor, sleep }) => {
            applyAction("assign", parameters);
            sleep(60_000);
            waitFor(
                query
                    .from({ t: "Ticket" })
                    .where(({ t }) => and(eq(t.id, parameters.ticket), eq(t.ready, true)))
                    .select(({ t }) => ({ id: t.id })),
                { timeoutMs: 86_400_000 }
            );
            applyAction("archive", parameters);
        }),
    },
});

const { result } = await app.actions.process({ ticket: "123" });
```

The module compiles the callback into portable delivery requests. Its own
actions maintain a private activity log. A release pins the activity projection and
the requested deliveries separately. The host lists the actions in
`plan.nodes[i].deferredActions`. Normal policy checks control who may
start one. Each step uses the submitter’s current authority. A service account
can start a run by authenticating and invoking the action itself.
The receipt and run are written in one transaction. A retry with the same
action key returns the same `result.runId`. Use the ticket itself to track
business progress. The private checkpoint can contain action inputs and
intermediate results.

Each `applyAction` calls a normal action and commits independently. A later step
can use its result. Calling another workflow returns that run's acceptance.
A cycle of workflow submissions is rejected when packaging.

Use `call("label", { id })` for a function that returns a single value.
The function runs with the submitting user's permission. After a lost
reply the run becomes `uncertain`. Only a definite rejection before execution
can be retried safely. A deployment that changes a pending function binding
stops the run at that call. Results already saved can still feed subsequent
actions. Use an encrypted handle for any credential a step must retain.

Use `stream("respond", parameters, { batchSize: 8, flushMs: 30 })` when
the program defines a private `batch` action. Its `items` parameter must be
a list of the stream's element type. Each batch has a stable `batchId`,
its run `id` and a zero-based item `offset`. The receiver chooses what
to persist and what to expose. The [assistant example](../ontology/src/examples/assistant.ts)
exposes partial output only to the user who asked. Slow streams renew
their delivery lease without holding a database transaction open.
If the connection breaks, committed batches survive. The run becomes
`uncertain` and the model request is not repeated automatically.

`sleep(ms)` uses the first time the step starts, including time spent offline. `sleepUntil(at)`
takes a timestamp and rounds up to the next millisecond if needed. Both
support parameters and earlier action results. `waitFor` checks
current query membership, including on entry, then sleeps until a write,
time boundary or timeout. Recheck critical preconditions inside the action.
`forEach(selection, { actionType: "archive" })` freezes one keyed selection before
the first call. A retry continues with the saved items. No transaction stays
open during a wait.

The durable checkpoint is a `WorkflowRun` object. Readers get a read-only
projection of that same object. Its key is the
`runId` in the receipt. An authenticated requester sees their own submissions.
A module can export the activity provider alongside its application. Compose
the two to publish run summaries in the same API. Both views use the same
installation, even after serializing the deployment graph.

```ts
import { compose } from "@party-stack/ontology-spec";
import { compileQuery, count, queryBuilder } from "@party-stack/ontology-spec/query";
import { workflowActivity, workflowOntology } from "@party-stack/workflows";

const app = compose({ id: "desk", imports: { tickets, activity: workflowActivity(tickets) } });
```

A server that needs a separate activity endpoint can instead open the installed
export on the original binding. A projected app cannot open it implicitly.

```ts
const view = yield * binding.get({ user: "alice" });
const activity = yield * view.openExport(workflowOntology);
const runs = queryBuilder<typeof workflowOntology.Type>().from({ run: "WorkflowRun" });
const byStatus = runs
    .groupBy(({ run }) => ({ status: run.status }))
    .select(({ status }) => ({ status, total: count() }));
const totals = yield * activity.backend.query(compileQuery({ byStatus }).document);
```

Ordinary replicas can follow that binding with a live query. `step` is the
zero-based current step, equal to `steps` after success. `attempts` counts action
dispatch attempts including retries. `wakeAt` reports a scheduled delay, retry
or query timeout. `failure` is a code. Raw arguments, intermediate results,
private lease deadlines and failure messages stay out of the published view.
The store disables journal retention to avoid copying inputs into past versions.
Activity readers use a snapshot and watch, so they see current progress and
can miss intermediate states.

A runtime alarm wakes due runs. Writes to a wait's dependencies also
mark it ready, including writes that race its first query. A durable wake
can resume work after eviction. Running programs keep their control flow
across a redeploy and use current action handlers and policy. Incompatible
contracts stop the affected run.
An acknowledged receipt can expire. The runner stops an ambiguous
dispatch as uncertain once its safe retry period ends.

## Private dependencies in handlers

A fixed dependency has no row selecting an instance. Declare it in `imports`,
supply it with `provide`, then open it through the handler's `env`.
For example, a publishing module can read the same catalog for every book.

```ts
import { queryBuilder } from "@party-stack/ontology-spec/query";

const entries = queryBuilder<typeof library.Type>().from({ e: "Entry" });
const publishing = implementation(
    s.ontology({
        id: "publishing",
        user: s.string(),
        functions: { entryIds: s.functionSignature({ parameters: {}, returnType: s.list(s.string()) }) },
    }),
    {
        imports: { catalog: { ontology: library, range: "^1.0.0" } },
        functions: {
            entryIds: async (_, { ontology, env }) => {
                const library = await ontology.open(env.catalog);
                return (await library.query(entries)).map((row) => row.id);
            },
        },
    }
);
export default provide(publishing, { catalog: { ...app, version: "1.1.0" } });
```

A function can also return an Effect and use `ontology.effect.query` and
`ontology.effect.open`. Each read uses a fresh authorized snapshot. Read related
roots together in a single query document when they need to agree. No transaction
stays open across network waits or streaming. Imports use their own storage and
policy. The client, including any open children, expires when the handler exits. A grant to aggregate over
extra rows gives no additional rights to open references on those rows.
Low-level provider code can use `providerEnvironment` from
`@party-stack/ontology-host/projection` inside an active provider operation.

The handler's `context` contains the authenticated fields declared by its ontology.
Its `env` contains private references supplied by the host. The two can use
the same names independently. A private reference belongs to that invocation. It cannot be reconstructed
by copying its fields, sent to another caller, or used after leaving that
invocation. A reference-valued property already declares a dependency by
ontology ID. Adding an import with that ID can specify a contract and version
range, but access still requires a readable property.

[Game sessions](src/composition.test.ts) show a handler opening both kinds.
Use the callback form of `provide` to share a fixed binding in its enclosing
instance. For example, the reader here caches the same store the writer updates.

```ts
const store = owned(directory);
const workspace = provide(app, () => ({
    writer: store,
    reader: provide(cachedProxy(api), { upstream: store }),
}));
```

A plain binding map creates independent instances. In a callback the first
fixed slot in sorted order owns the instance. Reusing its value selects that
slot, even from a nested binding. Separately constructed modules stay independent.
A cache can outlive a request, so its store must work without the caller's
private parent references. A reference-valued slot always selects its own instance.
`bindingReader(view)` lets the planner query several authorized views.

Select how a module uses its upstream at assembly time. Supply its `upstream`
slot with `provide`. For example, `provide(cachedProxy(api), { upstream: adapter(api, "crm") })`
keeps a read cache in front of a remote service. The host supplies the driver.

| Binding            | Reads and writes                                  | Child synchronization                                          |
| ------------------ | ------------------------------------------------- | -------------------------------------------------------------- |
| `proxy(api)`       | Forward to the caller's authorized upstream.      | No local state.                                                |
| `cachedProxy(api)` | Cache reads, confirm writes upstream.             | No local outbox.                                               |
| `replica(api)`     | Keep an intermediate replica with pending writes. | Serve the same user's child sessions when realtime is enabled. |

A speculative parent needs a verified `user`. Apply policy and narrow exports
on its upstream before opening the replica. Delivery includes that user's selected
actions. It grants no access to replica administration. See the
[RPC test](../ontology-server/src/hostedReplica.test.ts).

## Module action implementations

Use a declarative action program for ordinary edits. For JavaScript that needs encrypted values or a network request, declare an `operation` and export an `operationHandler` from its artifact.

```ts
// release authoring
const saveImplementation = operation({
    mode: "atomic",
    javascript: bundledSource,
    export: "save",
    runAs: "vault",
});

// artifact source
import { operationHandler } from "@party-stack/ontology-storage/module";

export const save = operationHandler(async ({ id, secret }, ctx) => {
    const plaintext = await ctx.encrypted.decrypt(secret);
    const data = await ctx.encrypted.encrypt(plaintext);
    await ctx.transaction((tx) => tx.put("Entry", { id, owner: ctx.caller, data }));
});
```

Pass the first value under `actions` in `implementation`. The example assumes a top-level encrypted `secret` parameter. [Seal it](../ontology/encrypted-values.md) before enqueueing the call. Use the platform executor for isolation. A trusted Node loader runs in process and provides no sandbox.

By default an operation uses its caller's identity. To run as a service account, the authenticated installer must be that account. The deployment plan identifies each such operation. The caller must be allowed to submit the action and the service user must independently satisfy the action policy. `ctx.caller` remains the original user. `ctx.user` is the account running the operation. The handler sees the owning component's types only. Give additional read access within the action policy when the normal view hides private properties. Reading a ciphertext elsewhere does not authorize decryption inside a handler.

`mode: "atomic"` joins the caller's write and receipt. It cannot issue network requests inside that transaction. Its optional `afterCommit` cleanup runs in memory and may be lost on a crash. Use durable delivery for required follow-up work. `mode: "effect"` can use its declared `imports` through `ctx.env`. It holds no transaction while waiting for I/O. A `ctx.transaction` reads its inputs before staging edits and rechecks the observed records and query results at commit. A conflict aborts the edits without replaying arbitrary code. Direct effect calls have no durable receipt. Choose a workflow when you need recovery of a multi-step operation.

An effect operation can wait briefly for another caller to finish. For example, two requests may need the same resource. \`ctx.waitFor\` observes the authorized records and queries read by its predicate. The predicate can run repeatedly, so keep it free of side effects. The result is a snapshot. Check again before a protected operation.

\`\`\`ts
const ready = await ctx.waitFor(async (tx) => {
const job = await tx.get("Export", id);
return job?.status === "ready";
}, { timeoutMs: 5000 });
\`\`\`

Registration precedes the comparison so an intervening write wakes the caller. The wait returns false on timeout and releases its observation when the call ends. Atomic actions cannot wait. For a wait that must survive process loss, use a workflow's durable \`waitFor\`.

## Egress in a trusted function

A package can name a URL. The platform independently approves the exact
HTTPS origin. The default grant permits GET at that path and below.
An absolute request path must stay under that prefix. The platform follows
no redirects. With no approved origins, ordinary URL grants fail at planning.

```ts
import { schema as s } from "@party-stack/ontology-spec";
import { egress, module, implementation } from "@party-stack/ontology/module";
import { Platform } from "@party-stack/runtime";

const origin = "https://directory.example";
const platform = Platform.layer(runtimeLayer, { executor, egress: { origins: [origin] } });
const reader = module({
    imports: { service: s.egressReference() },
    exports: { reader: s.ontologyReference(statusContract) },
    build({ service }) {
        return {
            reader: implementation(statusContract, {
                functions: {
                    status: {
                        imports: { service },
                        run: async (_, { ontology, env }) => {
                            const http = await ontology.egress.open(env.service);
                            return (await http.fetch("/api/status")).text();
                        },
                    },
                },
            }),
        };
    },
});
const app = reader({ service: egress(origin + "/api/status") });
```

A module is a build-time function. Call it once with the imports it
requires. An implementation is the resulting behavior of one ontology.
Use `provide` for its remaining reference targets or ontology bindings.
A fixed grant can also go directly into a function's `imports` if the
target is already known. No separate egress list is needed.

Bundle the handler and keep `platform` alive for the whole serving scope.
Only `status` receives `env.service`. To require a narrower grant at the
module boundary, use `egress({ methods: ["GET"], pathPrefix: "/api/status" })`
as the import type. Exceeding the supplied grant fails assembly.

Review `plan.nodes[i].functionEgress` and the target pins before installation.
Each approved origin allows packages to request any path or HTTP method
on that origin. For tighter platform limits, custom signing, or WebSockets,
use a named driver instead of granting the origin. For example, pass
`egressProvider("directory", { version: "1", origin, limits: { methods: ["GET"], pathPrefix: "/api" }, fetch: sendDirectoryRequest })`
in the host's `providers` and supply `egress("directory", { pathPrefix: "/api/status" })`.
A trusted transport must preserve the destination, cancellation and redirect policy.

An adapter can consume the same binding through
`adapter(books, "catalog", { imports: { service: egress(origin + "/api/status") } })`.
A trusted adapter uses `yield* providerEnvironment(driver)` inside an invocation.

A property such as `egress: s.egressReference("saved")` declares a row-selected
slot. Bind it on the module that owns the property, for example
`provide(inventory, { saved: egress("accounts", { pathPrefix: "/api" }) })`.
A driver which manages credentials itself must declare the exact `source: { objectType, property }`.
Alternatively a module can bind `authorization: { actionType, objectType, property }` on an egress import with a pinned HTTPS origin. The signing operation belongs to the same component, runs as its installer and checks the current credential. The transport only forwards the resulting request. [Hosted Connect](../connect/README.md#hosted-connect) uses this path and needs no credential-aware driver. For a fixed token-exchange endpoint, `authorization: "provided"` permits a handler-supplied authorization header on that pinned import only.
The issuing ontology attaches the row key when projecting the property.
Control access with the inventory's policy. For example, let a user read an
account's ID and expose the egress property only when an administrator has
set `allowCodeAccess`. Every trusted handler with the same view can use that
property. Give a consumer a projection without the property when it only
needs metadata. Extra objects granted for a function's reads do not authorize
outbound requests.

The consuming module imports the inventory. Only fixed destinations need
entries in the function's `egress` list.

```ts
const definition = implementation(ontology, {
    imports: { inventory },
    functions: { lookup },
});
```

Open a saved handle through the ontology that supplied it.

```ts
const inventory = await ontology.open(env.inventory);
const [row] = await inventory.query(myAccounts);
if (!row) return "No account";
const account = await inventory.egress.open(row.egress);
return (await account.fetch("/api/me")).text();
```

Use `ontology.effect.egress.open` in Effect handlers. The
[Connect example](../ontology/src/connectEgress.test.ts) scopes credentials
to the same tenant as the inventory. The host verifies the readable source
property on open and dispatch, including through compositions and caches.
A handler can call an external service without first opening a data transaction.
Each ontology query uses a fresh snapshot, including any row checks required to
authorize it. Use the backend reader's `snapshot` to group dependent reads.
Connect checks the current account before each outbound request. A streamed
function checks invocation access at entry and rechecks on protected operations.
Already computed values may still arrive after a permission change.

For sockets, opt in on the binding and supply a driver with `createWebSocket`.
A socket-only binding is `egress("events", { methods: [], webSocket: true })`.
The driver opens the corresponding WSS path and selects its authentication
and subprotocols. It returns `{ socket }` and can add a `check` effect for
account revocation. A handler sees only messages. One handler could read a single message.

```ts
const events = await ontology.egress.open(env.events);
const socket = await events.webSocket("/activity");
try {
    await socket.send("subscribe");
    return await socket.receive(); // string, Uint8Array or null on a clean close
} finally {
    await socket.close();
}
```

The socket closes with the invocation. Access is checked on send and before
and after each receive. Packaged functions running inside a Dynamic Worker
can stream HTTP responses. The isolated bridge does not expose raw sockets.
A clean peer disconnect delivers preceding messages and then returns `null`.
Closing locally, releasing the scope or losing permission discards buffered
messages. An overflow closes the socket and returns an error.

- The default is GET. Paths are absolute within one origin and must fit the
  permitted path segments. The host filters headers, rejects redirects and
  omits ambient credentials. Keep escaped user data in the query string.
- Opening a fixed import requires the original private handle. A record
  reference can be serialized, but using it requires a new access check.
  Public ontology RPC and browser replicas expose no HTTP tunnel.
- This API controls calls through the host. Only run trusted JavaScript in a
  loader with ambient egress access. Use platform controls to restrict other
  outbound calls. A function can run repeatedly, and sending a request cannot
  participate in its database transaction. Prefer read-only operations here.

## Assemble a module

An `implementation` supplies the behavior of one ontology. A `module` builds
named exports from declared imports. Pick the export you want to deploy.
For example, an issue tracker can share its task data with a read-only view.

```ts
import { schema as s } from "@party-stack/ontology-spec";
import { build, implementation, module, projected } from "@party-stack/ontology/module";

const tasks = s.ontology({
    id: "tasks",
    objectTypes: {
        Task: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), title: s.string(), notes: s.string() },
        }),
    },
});
const tracker = module({
    imports: { source: tasks },
    build({ source }) {
        const preview = projected(source, { objectTypes: { Task: ["id", "title"] } });
        return { source, preview };
    },
});

const installed = tracker({ source: implementation(tasks) });
const graph = build(installed.preview);
```

Calling the module checks the contract before calling the builder. An import can also
require a package version using `{ ontology: tasks, range: "^1.0.0" }`.
Building the preview includes its dependency but exposes only the projected
fields. Deploying two graphs separately creates separate installations.
Use `imports: { source: s.ontologyReference(tasks), http: s.egressReference() }` to require a network
destination too. Supply the concrete `egress(...)` once at assembly and
pass it to the specific implementations or adapters that use it.

For installer forms, `module({ imports, exports, build }).ir` is plain data.
Both sides take schema types. A named ontology declaration also pins its
contract. An ID alone lets the installer choose a definition with that ID.
Object reference fields validate the key type. Authorization and object
existence are checked by the receiving ontology when the key is used.

```ts
const configured = module({
    imports: { source: s.ontologyReference(tasks), reviewer: s.objectReference("User"), limit: s.integer() },
    exports: { source: tasks, reviewer: s.objectReference("User"), limit: s.integer() },
    build: ({ source, reviewer, limit }) => ({ source, reviewer, limit }),
});
const form = JSON.parse(JSON.stringify(configured.ir));
checkModuleInputs(form, { source: implementation(tasks), reviewer: "pat", limit: 20 });
```

The same validation runs on assembly. Only top-level resource slots can
receive authority. A stored reference by itself cannot supply a provider.
Source packages may omit `exports` to return authoring helpers. A factory's
code stays on the build machine. For a packaged implementation,
`releaseInterface(release)` describes the unresolved resources and the
exported ontology without running the code. Values have already been
compiled into this release. Bind the remaining providers with `provide`.
Use named ontology contracts for publishing and keep credentials out of
ordinary configuration fields.

A managed declaration can refer to previously declared objects by key.

```ts
const team = implementation(directory, {
    objects(object) {
        const manager = object("Employee", { id: "lead", managers: [] });
        object("Employee", { id: "dev", managers: [{ account: manager }] });
    },
});
```

The callback runs when authoring the implementation. The release contains
ordinary values. The host infers dependencies from object references,
including references in lists and structs, and calls lifecycle actions as
the installer. A reference cycle among new objects or a dangling reference
to a removed object aborts reconciliation. Remove dependents first or remove
the whole set together.

### One transaction or independent providers

Use `owned(compose({ id: "workspace", imports: { directory, tasks } }))`
to combine unplaced local implementations. The owner shares a transaction,
journal and receipt table. Each slot retains its own migration history.
The owner plans from the versions installed together and activates the
result in a single generation. Keep slot names stable. An unknown revision,
removing a component or renaming its slot fails closed. A standalone owner
can adopt components if its ID and revision identify a single retained
schema. [This upgrade test](src/componentHistory.test.ts) adds an independent
component to a running app, then changes the original component's schema.

Managed objects keep their installation proof through a migration. During
cutover the owner checks the old row against the recorded fingerprint,
then runs the same conversion on that verified value. An intervening edit
to a row being migrated causes a conflict. Restore the intended value
before retrying the same upgrade. Subscription owners use stable type IDs,
so a rename can preserve the existing handle and original deadline.

Combine disjoint schemas first,
then choose storage and project the public surface. Use plain `compose` to
query separately placed stores. A join across those stores has no common
transaction.

The [account removal test](src/identity.test.ts) exercises a directory and
task implementation in one owner. The entry policy controls who can start a
workflow. On wake the owner checks the saved user and the current policy for
each operation. A policy on an enclosing view governs requests through that
view. Put a check in the owner if it must also apply to background work.

## Combining sources

Use `compose({ id, imports })` for the union of public contracts. A collision
requires a local name. For example, two services can both publish `User`.

```ts
const desk = compose({
    id: "desk",
    imports: {
        sales: alias(people, { objectTypes: { User: "Customer" }, actionTypes: { add: "addCustomer" } }),
        support: alias(people, { objectTypes: { User: "Agent" }, actionTypes: { add: "addAgent" } }),
    },
});
const app = provide(desk, { sales: salesModule, support: supportModule });
```

The [two-source test](src/composition.test.ts) writes the same key in both
stores. Each import keeps its original contract and policy. Local names apply
to object types, action types and functions. Types carrying source-bound
handles keep their original object names so grants remain unambiguous.
For custom links, context, a narrower surface or a policy, give the composition
an explicit ontology.

The [document editor](src/editor.test.ts) presents one public ontology using
`compose({ ontology: editor, imports: { document, writing, cursors } })`.
Supply `document: parentObject(self)` to read just the document holding
the editor reference. A query for all documents returns that one object.
The import defines the visible fields. The host gets the key from the
reference and verifies access under the current caller's policy. The other imports own text runs and cursor positions. Each action
runs on one source. A separate, revision-checked save writes searchable content
to the library. Coordinate retries explicitly when a workflow crosses sources.

The [mixed storage example](../../apps/desktop/src/storage.test.ts) uses an
owned Projects module and another owned module stored in DuckDB or DuckLake. One read
returns projects and a count and sum over spans. Each provider owns its
transaction. The result has no common snapshot across the two stores.

For an unrestricted binding with the same schema, the planner can forward
an independent query fragment intact when a single source owns every
dependency. Policy filters and narrower projections stay with the authorized
reader. If a provider declines an aggregate with `NotImplemented`, the local
evaluator still observes the read budget. A denial ends the read.

Choose storage when binding the implementation.

```ts
const app = provide(workspaceModule, ({ self }) => ({
    editor: provide(editing, {
        document: parentObject(self),
        writing: owned(writingModule, { storage: pooled() }),
        cursors: owned(cursorModule, { storage: memory() }),
    }),
}));
```

Handlers open declared imports with `await ontology.open(env.document)`.
No parent import is implicit. To give a child ordinary workspace access,
declare a workspace import and supply `workspace: self`. For a narrower API
use `projected(self, fields)`. The handler's `parentObject` metadata contains
the referring object type and primary key, or `null` at the root. The metadata
grants no access on its own. A handler that needs only the current title
can query the whole import without constructing a primary key filter.

```ts
const documents = await ontology.open(env.document);
const [current] = await documents.query(queryBuilder<typeof document.Type>().from({ d: "Document" }));
return current?.title;
```

The callback can reuse a fixed dependency in a child by passing the same
variable to both. The compiler records a path to the enclosing binding in
the release graph. Each workspace still gets its own copy. Use a plain
binding map when each occurrence should start an independent instance.

Use `projected(workspace, fields)` to type an application's subset of a larger
definition. On the server, `yield* workspaceView.projected(fields)` restricts
the authenticated view to the same selection, including its feeds and which
handles it can open. Each app can replicate just that view.

- `isolated()` is the default. Opening a reference to an isolated workspace
  starts a new storage boundary. Fixed imports inherit the workspace owner.
- `pooled()` lets a platform reuse physical tables for siblings at this binding
  within the nearest enclosing storage boundary. Every editor still has its own
  rows, receipts, journal, files and migrations. A platform without shared
  tables can use separate stores. Each instance still has its own identity.
- `memory()` keeps presence only while the instance is active. It supports
  querying and watching without a replay journal. Configure offline pins
  separately. Presence expiration during a long session is an application
  concern.

The host rejects an in-place change of storage layout. Moving existing data
between layouts requires an explicit transfer.

## Build and roll out

- Use `buildModule` to package one owned leaf. `build` accepts modules and packaged
  leaves and deduplicates identical bundles in a verified graph. The CLI can
  bundle inline functions in static `provide` trees, including child modules
  imported from relative files. Package dynamic choices as leaves first. Use
  `implementation({ release, exports: { functions: ["label"] } })` to expose
  a smaller public contract from a packaged release. Exports never change the
  dependencies the implementation needs. An unexported reference field cannot
  become a fixed import by narrowing the public schema.
  The [bundler test](../ontology/src/bundle.test.ts) changes code in place
  while retaining the instance address. `encodeGraph` and `decodeGraph` carry
  releases between trusted processes. Every published ontology needs an ID.
- A module may declare a semantic `version` and require versions of its imports.
  Supply concrete dependency choices with `provide`. The [CLI](../ontology/README.md#pull-build-and-deploy)
  records them in `ontology.lock`. For programmatic builds, use `lockfile(graph)`
  and `build(app, { lock })`. Deployment uses the exact verified graph.
- Select a driver with `adapter(ontology, "billing")` or `adapter(module, "billing")`.
  Install it with `makeHost({ providers: [adapterProvider("billing", driver)] })`. Names identify
  bindings, so two contracts with the same ontology ID can use independent
  credentials. A deployment pins the driver version. Register the same name
  and version after restarting the host.
- Use `const plan = yield* host.plan(name, graphOrDigest)` to review changes
  to storage, versions, adapter pins and dependencies. Planning validates
  migrations against deployment history. It does not publish a graph, run
  JavaScript, open a connection or enumerate future reference instances.
  Pass the result to `yield* host.deploy(plan)` on the same host. If someone
  deployed in between, review a fresh plan.
- `host.publish(graph)` stores an immutable graph. `host.deploy(name, graphOrDigest)`
  checks providers and function resolvers, then advances the active generation.
  Configure JavaScript loading only for trusted artifacts. Keep the full graph
  private. It contains implementations, history and private definitions.
- Set `expected` to `null` for a new installation or to the generation returned
  by `host.current(name)` for a conditional update. Reapplying the same release with the same
  drivers leaves its generation alone. A new version must support migrations from older
  deployed revisions, including for dormant instances.
- The first acquisition of each partition installs the selected release and
  starts its scheduler. New requests follow a compatible rollout. Stale handles
  fail and callers must get a new view. An incompatible contract needs a new
  binding. The catalog records the desired generation before lazy storage work,
  so an individual migration failure can still block a partition.
- Admission and owner sharing are local to the host. A distributed installation
  needs a single active owner or provider fencing per partition. Deployment
  does not coordinate a distributed transaction across providers.

The default catalog uses a dedicated runtime partition. Supply
`deployments: makeDeployments(tables)` to choose a separate durable control store.
See [PostgreSQL tenant schemas](../sql-ontology-storage/README.md#tenant-schemas)
and [Durable Object bindings](../durable-object-runtime/README.md#host-a-module-leaf).

## Work offline without a server

```ts
import { makeReplicaHost, type UpstreamAddress } from "@party-stack/ontology-host";

const openDevice = (client: UpstreamAddress["client"], userId: string) =>
    Effect.gen(function* () {
        const replicas = yield* makeReplicaHost({
            scope: "example-device",
            resolve: {
                "workspaces/:id": ({ id }) =>
                    Effect.succeed({
                        upstream: { client, ontology: "workspaces/" + encodeURIComponent(id) },
                        context: { user: userId },
                    }),
            },
        });
        const { pins } = yield* replicas.syncOnce("workspaces/one");
        const saved = yield* replicas.partitions;
        return { replicas, pins, saved };
    });
```

The replica host owns acquisition, retained definitions and the partition
inventory. Use `get(name)` for a scoped replica, `syncOnce(name, { revalidate: true })`
for explicit refresh, `invalidate(name)` to close an owner without deleting its
store and `forget(name)` to remove local data even after credentials expire.
Keep a device's trusted address table scoped to one account or include the
account in the address. A scope separates inventories and storage namespaces.
Keep existing names and scope when migrating an app.

For a referenced ontology, save the opened SDK replica's `address` and pass
it as `upstream.ontology`. It identifies how to reach the target and contains
no credentials. Use the same device name for a saved download. Another path
to the same instance requires an online check of its source and caller before
the device can reuse the download. Already downloaded data remains available
offline until the device removes it.

Use [the server](../ontology-server/README.md) only for clients crossing an RPC
boundary. Public bindings take a verified caller, while `replicaResolver` exposes
private device controls to explicitly trusted peers.

## Examples and measurements

- [Game sessions and a shared leaderboard](src/composition.test.ts) exercise a query across two providers.
- [Adjacent map cells](src/map.test.ts) reuse overlapping replicas at two zoom levels.
- [Document editing](../ontology-server/src/hosted.test.ts) exercises encoded document IDs and caller isolation.
- [Form previews](../ontology-server/src/publishedForm.test.ts) use a separate gateway identity and test revocation.
- After building this package, run `node packages/ontology-host/bench/bind.ts`
  to measure hosted lookups with a synthetic provider. The `providerEnvironment`
  measurement isolates repeated import checks inside a handler and excludes
  the first call, database reads and network time.
