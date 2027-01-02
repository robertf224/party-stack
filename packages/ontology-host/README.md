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
import { implementOntology, provide, schema as s, type OntologyReference } from "@party-stack/ontology-spec";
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

const app = provide(implementOntology(library), {
    editor: implementOntology(editor, { version: "1.0.0" }),
});
const graph = build(app);

const program = Effect.gen(function* () {
    const host = yield* makeHost();
    yield* host.deploy("books", graph, { expected: null });
    const books = yield* host.bind("books", library);

    // In a server, supply these values from a verified session.
    const view = yield* books.get({ user: "sam" });
    yield* view.backend.applyAction({ name: "add", id: "create-1", parameters: { id: "intro" } });
    const {
        data: { entries },
    } = yield* view.backend.execute({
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

`makeInstancePool(open, { idleRetentionMs })` shares one activation per
address within this process. `pool.get(address)` retains it for the caller's
scope. `pool.invalidate(address)` closes it and waits for disposal before
another activation starts. Addresses can be strings or records of storage
values. Field ordering has no effect. Scope the pool to one deployment and
include every identity that affects visibility. For example, the
[Foundry adapter](../foundry-ontology/README.md#one-adapter-per-connection-and-access-scope)
keys instances by the authorized user, the egress reference from Connect
and the target ontology. The pool controls lifetime. Its key conveys no
permission. Check the caller's grant on access, even when a cache can answer
locally. On trusted egress handles, `yield* grant.check` rechecks the
deployment, scope and readable source property without a network request.

A subscription and its delivery progress are durable data. A live socket
belongs to the running adapter and reopens on demand.

## Publish and install a release

Keep the host private. Configure publication and installation separately.
The two policies can share a login while granting different permissions.

```ts
const install = Effect.gen(function* () {
    const host = yield* makeHost({
        publication: {
            authenticate: (request: Request) => sessions.verify(request),
            authorize: (user, release) => catalog.canPublish(user, release),
        },
        installation: {
            // Use the control plane's existing login, independent of the module.
            authenticate: (request: Request) => sessions.verify(request),
            authorize: (user, plan, operation) => catalog.canInstall(user, plan, operation),
        },
    });
    const plan = yield* host.plan("support", publishedId, { credential: reviewRequest });
    return yield* host.deploy(plan, { credential: approvalRequest });
});
```

The verifier returns a durable user ID or undefined. The installation policy
reviews the target, release and outbound grants. It runs before code loads
and again at activation, so check permission without side effects. Use a
separate control plane for this check. Opening the installation under
review can deadlock its exclusive activation. A plan carries no credentials.
Only the reviewer can apply it. The host can also plan and install in one call with
`yield* host.deploy("support", publishedId, { credential: request })`.

For a UI or CLI, `yield* openRegistry(host, credential)` binds
`registryOntology` and `yield* openHosting(host, credential)` binds
`hostingOntology`. Expose each binding only to its caller. The host keeps
credentials out of the graph, plan and action parameters. A
[typed client](../ontology/src/module-node.ts) uses ordinary SDK operations.

```ts
const install = Effect.gen(function* () {
    const { result: release } = yield* registry.actions.publish({
        release: graph.id,
        graph: new Blob([encodeGraph(graph)], { type: "application/json" }),
    });
    const target = { name: "support", release };
    const { plan, review } = yield* client.functions.plan(target);
    if (yield* confirmPlan(plan)) {
        const { result } = yield* client.actions.deploy({ ...target, review });
        return result;
    }
});
```

The [registry](src/registry.test.ts) rejects uploads without `publication`.
It checks the publisher's permission for the claimed digest before reading
the attachment and again after verifying the graph. Supply one UTF-8
`encodeGraph` attachment of at most 64 MiB. Publication stores an immutable
graph without executing it or moving a deployment. The only result is its
digest. Repeating a publication requires current permission. A successful
publication remains available if a subsequent installation is denied.

The hosting client can only select a published release by ID. A review
digest identifies what the installer reviewed. It conveys no authority.
The action recomputes the plan and checks the current identity and
permissions. On a stale review or a lost response, read the plan again
before proceeding. The action has no durable receipt for automatic retries.

Reserve `host.publish(graph)` and direct graph inputs to `host.plan` or
`host.deploy` for trusted code. They bypass the registry. A host without
`installation` supports local bootstrap without an installer identity. It
rejects credentials, caller-supplied IDs and installs that need an owner.

### Download predictions for an installed release

On a hosted endpoint the meta ontology's `Ontology.release` contains the
installed graph digest, its deployment generation and the prediction digests
for visible actions. `ActionType` rows contain their public contracts. A
`Prediction` row carries a portable atomic program. The host packages these
rows after projecting the caller's view. A digest from another user's view
does not grant access to their program.

The regular metadata pull reads only the programs for the selected actions
and checks each digest against the action ID, name, parameter types and
program before returning a definition. The authenticated descriptor is the
trust root. The replica keeps those rows for offline use and replays pending
intent when a predictor changes. No server bundle or import credential is
part of this download. Standalone metadata providers can still supply inline
predictions.

## Scheduled actions

A subscription belongs to a property on an object. Create that object through
an authorized action or declare it in the module's `objects`. The host uses
the same actions for installation and ordinary writes. For example, the
[maintenance module](../ontology-subscriptions/README.md#define-the-owner)
declares a `Job` with a ten-minute timer.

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
import { implementOntology, provide } from "@party-stack/ontology-spec";
import { and, eq } from "@party-stack/ontology-spec/query";
import { workflows } from "@party-stack/workflows";

const jobs = provide(workflows);
const support = implementOntology(ontology, {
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

The [workflows library](../workflows/README.md) compiles the callback at
build time. Look for `kind: "private"` in `plan.nodes[i].actionTypes.process`.
The release pins the private state and its handlers. Each handler requests
one operation. Its reply expression selects a new subscription or produces
a final result. The same host can run a [custom private action](src/programs.test.ts)
without the workflows library.

Normal policy checks control who may submit an action. Each domain operation
uses the submitter’s current authority. A service account can start a run by
authenticating and invoking the action itself.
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

Use `call("respond", parameters, { batchSize: 8, flushMs: 30 })` when the function returns a stream and
the module declares a private `receive.batch` action. Its `items` parameter must be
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
`forEach(selection, row => applyAction("archive", { id: row.id }))` freezes
one keyed selection before the first call. Use `{ key: "id" }` as the third
argument when the key cannot be inferred. The body can call functions,
branch with `caseWhen`, wait, edit atomically and issue further actions.
Each row has private results. The compiler generates ordinary parameters for
the selected rows and current index, and computes the inputs needed after
each reply. The next subscription carries those parameters, so a retry can
continue with the saved items. After the loop only the outer bindings remain.
No transaction stays open during a wait.

A module can save a final result with a private `receive.completed` action.
Declare its `result` parameter as a struct. Return that shape from every
terminal path. The handler commits alongside the last progress update.
See the [completion example](src/completion.test.ts).

The workflow module maintains its `WorkflowRun` activity log in the same
transaction as the private checkpoint. Its private `next` property owns the
one active subscription. A module may expose a policy-checked action to
clear it and stop future work. The default read-only projection is keyed by the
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
const summarize = Effect.gen(function* () {
    const view = yield* binding.get({ user: "alice" });
    const activity = yield* view.openExport(workflowOntology);
    const runs = queryBuilder<typeof workflowOntology.Type>().from({ run: "WorkflowRun" });
    const byStatus = runs
        .groupBy(({ run }) => ({ status: run.status }))
        .select(({ status }) => ({ status, total: count() }));
    return (yield* activity.backend.execute(compileQuery({ byStatus }).document)).data;
});
```

Ordinary replicas can follow that binding with a live query. The module
provides `step` and `steps` as progress metadata. `step` is the zero-based
position in the authored program, equal to `steps` after success. It can
skip positions or move backward during branches and loops. `attempts` counts action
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

An external action can opt in to redelivery when its destination deduplicates
the same operation ID **and returns the original committed result**. Declare
this on the trusted provider for that action.

```ts
actionProvider("carrier", {
    version: "1",
    receipts: { sourceId: "carrier/account-a", resultRetentionMs: 60_000 },
    run: (_storage, request, beforeSend) =>
        Effect.gen(function* () {
            const carrier = yield* openCarrierForCurrentUser();
            yield* beforeSend;
            return (yield* carrier.applyAction({ ...request, id: "shipping/" + request.id })).result;
        }),
});
```

Use a conservative window that allows for transmission time. Recheck with
`beforeSend` after asynchronous preparation. Changing the provider, version or
receipt store prevents replay. A shorter window takes effect immediately and
a longer one cannot extend a pending attempt. Omit `receipts` if the remote
system cannot guarantee this behavior. The default after a lost reply is
`uncertain`. This promise applies only to durable deliveries and leaves
client outbox retry policy unchanged.

## Private dependencies in handlers

A fixed dependency has no row selecting an instance. Declare it in `imports`,
supply it with `provide`, then open it through the handler's `env`.
For example, a publishing module can read the same catalog for every book.

```ts
import { queryBuilder } from "@party-stack/ontology-spec/query";

const entries = queryBuilder<typeof library.Type>().from({ e: "Entry" });
const publishing = implementOntology(
    s.ontology({
        id: "publishing",
        user: s.string(),
        functions: { entryIds: s.functionSignature({ parameters: {}, returnType: s.list(s.string()) }) },
    }),
    {
        imports: { catalog: { ontology: library, range: "^1.0.0" } },
        functions: {
            entryIds: async (_, ctx) => {
                const library = await ctx.open(ctx.env.catalog);
                return (await library.query(entries)).map((row) => row.id);
            },
        },
    }
);
export default provide(publishing, { catalog: { ...app, version: "1.1.0" } });
```

A function can also return an Effect and use `ctx.effect.query` and
`ctx.effect.open`. Each read uses a fresh authorized snapshot. Read related
roots together in a single query document when they need to agree. No transaction
stays open across network waits or streaming. Imports use their own storage and
policy. The client, including any open children, expires when the handler exits. A grant to aggregate over
extra rows gives no additional rights to open references on those rows.
Low-level provider code can use `providerEnvironment` from
`@party-stack/ontology-host/projection` inside an active provider operation.

The second argument, `ctx`, is the current authorized view. Call `ctx.query`
to read it. A child from `await ctx.open(ctx.env.catalog)` has its own `query`,
`open` and `egress.open`. Open each grant on the view that supplied it.
A snapshot action only receives the local query methods and returns edits.
An effect action can use `ctx.transaction` and `ctx.egress.open`. An adapter
constructs the backend, so its view can open dependencies but cannot query itself.

A handler receives `user`, `session`, `parentObject` and `env`. Only declared
session fields are visible. Under `runAs`, an action uses the service account
as `user`, keeps the initiating account in `caller` and drops session claims.
The host keeps deployment credentials and storage keys private. A private reference belongs to that invocation. It cannot be reconstructed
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

Use `actionTypes` for every action implementation. A bare JavaScript handler reads an authorized snapshot and returns `{ edits, result }`. The owner validates the edits and commits them with the receipt. For code that needs transaction or encryption access, declare the execution mode alongside `run`.

```ts
import { implementOntology, provide, egress } from "@party-stack/ontology/module";
import * as s from "@party-stack/ontology/schema";

export default provide(
    implementOntology(vault, {
        actionTypes: {
            save: {
                mode: "atomic",
                runAs: "vault",
                run: async ({ id, secret }, ctx) => {
                    const plaintext = await ctx.encrypted.decrypt(secret);
                    const data = await ctx.encrypted.encrypt(plaintext);
                    await ctx.transaction((tx) => tx.put("Entry", { id, data }));
                },
            },
            notify: {
                mode: "effect",
                imports: { alerts: s.egressReference() },
                run: async ({ id }, ctx) => {
                    const alerts = await ctx.egress.open(ctx.env.alerts);
                    const response = await alerts.fetch("/notify", { method: "POST", body: id });
                    return response.ok;
                },
            },
        },
    }),
    { alerts: egress("https://alerts.example", { methods: ["POST"] }) }
);
```

Bundle the source with `bundleDeployment`. The build extracts each handler and its lexical dependencies. An already bundled implementation can provide `javascript` and `export` instead of `run`. The artifact exports a normal function of `(parameters, ctx)`. The runtime handles serialization. Use the platform executor for isolation. A trusted Node loader runs in process and provides no sandbox.

The example assumes an encrypted `secret` parameter. [Seal it](../ontology/encrypted-values.md) before enqueueing. By default a stateful action runs as the user who invoked it. A `runAs` binding can select the authenticated installer's user ID. Both users must satisfy the action policy. The plan identifies the account, imports and owner in `plan.nodes[i].actionTypes.save`.

An action invoked by Alice with `runAs: "mail"` sees `ctx.invokedBy === "alice"` and `ctx.user === "mail"`. The handler runs without Alice's session claims. `invokedBy` describes this invocation. A later subscription delivery has its own identity. The handler sees its own implementation's types. The owner checks access before it decrypts a submitted parameter or a value read by this action.

- `atomic` joins the caller's write and receipt. It cannot issue network requests inside that transaction. Calling `ctx.afterCommit(data)` passes that data to the handler's optional `afterCommit` function once the write commits. Cleanup can use declared imports and read state. It may be lost on a crash. Use durable delivery for required follow-up work.
- `effect` can use declared `imports` through `ctx.env`. It holds no transaction while waiting for I/O. A `ctx.transaction` reads its inputs before staging edits and rechecks observed records and query results at commit. A conflict aborts the edits without replaying arbitrary code. Direct effects have no durable receipt. Use a workflow to recover multi-step work.
- `ctx.waitFor` in an effect action observes the records and queries read by a predicate. It may run repeatedly. Keep the predicate free of side effects and recheck before a protected operation.

```ts
const ready = await ctx.waitFor(
    async (tx) => {
        const job = await tx.get("Export", id);
        return job?.status === "ready";
    },
    { timeoutMs: 5000 }
);
```

Registration precedes the comparison so an intervening write wakes the caller. The wait returns false on timeout and releases its observation when the call ends. Use a workflow's `waitFor` for a wait that must survive process loss.

### Read and create attachments

Functions and effect actions can read files from authorized object properties. A handle carries its source. The owner checks that the property still contains the file before returning metadata or opening the byte stream. Additional rows granted to a function for a calculation do not expand these grants.

```ts
const info = await ctx.attachments.metadata(file);
const prefix = await ctx.attachments.blob(file, { range: { offset: 0, length: 1024 } });
const { stream } = await ctx.attachments.open(file);
```

`stream` is an Effect stream of byte chunks. Consume it during this invocation. Functions also have `ctx.effect.attachments`. Use `blob` for small results up to 64 MiB.

An effect action on an owned store can stage a Blob or a stream and link it in a short transaction. The action can inspect its own new file before committing. Each new file is held for this invocation. A committed object takes over retention. If the write fails, garbage collection can reclaim the file. Handing another invocation an ID grants no access.

```ts
const file = await ctx.attachments.create({
    stream: response.body!,
    type: "application/pdf",
    name: "invoice.pdf",
});
await ctx.transaction(async (tx) => {
    const invoice = await tx.get("Invoice", id);
    if (!invoice) throw new Error("Unknown invoice");
    await tx.put("Invoice", { ...invoice, file });
});
```

Snapshot and atomic actions have no file I/O. Use ordinary input uploads for a caller-supplied file on a transactional edit. An effect action can consume it later from the stored object.

## WebAssembly in a handler

Import a library with named exports from a TypeScript module. One handler
can use the same calculation for a function and an action.

```ts
import { implementOntology } from "@party-stack/ontology/module";
import { add } from "./sum.wasm";

export default implementOntology(counter, {
    functions: { step: ({ n }) => add(n, 2) },
    actionTypes: { advance: ({ n }) => ({ edits: [], result: add(n, 3) }) },
});
```

Use `bundleModule` or `bundleDeployment` in the Node build. Include a
TypeScript declaration for the Wasm exports. The build packages only
libraries reached by each handler. Replacing a binary changes the
implementation identity, even when the ontology and the handler's
TypeScript stay the same.

Libraries must be self-contained. A trusted Node host compiles the embedded
bytes. The isolated Workers executor supplies compiled Wasm imports and
starts fresh for each call. Keep state that must survive in the ontology.
Use the ordinary action context for transactions and egress. This path
does not supply WASI, custom Wasm imports or direct Foundry deployment.

## Egress in a trusted function

A package can name a URL. The platform independently approves the exact
HTTPS origin. The default grant permits GET at that path and below.
An absolute request path must stay under that prefix. The platform follows
no redirects. With no approved origins, ordinary URL grants fail at planning.

```ts
import { schema as s } from "@party-stack/ontology-spec";
import { egress, module, implementOntology, provide } from "@party-stack/ontology/module";
import { Platform } from "@party-stack/runtime";

const origin = "https://directory.example";
const platform = Platform.layer(runtimeLayer, { executor, egress: { allow: [origin] } });
const reader = module({
    imports: { service: s.egressReference() },
    exports: { reader: s.ontologyReference(statusContract) },
    build({ service }) {
        return {
            reader: provide(
                implementOntology(statusContract, {
                    functions: {
                        status: {
                            imports: { service: s.egressReference() },
                            run: async (_, ctx) => {
                                const http = await ctx.egress.open(ctx.env.service);
                                return (await http.fetch("/api/status")).text();
                            },
                        },
                    },
                }),
                { service }
            ),
        };
    },
});
const app = provide(reader, { service: egress(origin + "/api/status") });
```

A module declares the imports that `provide` accepts at build time.
An implementation supplies the behavior of one ontology.
Use `provide` for its remaining reference targets or ontology bindings.
A handler declares the inputs it uses and `provide` supplies them.
Only `status` receives `env.service`. The enclosing module can accept that
destination as an input or supply it internally. A caller can also bind an
unfilled input with a stored handle at instance creation. Restrictions
belong to the issued grant. An import does not change it.

Review each handler's `imports` on `node.functions` and `node.actionTypes` in
the deployment plan. For a selected grant, `node.imports[slot].source` identifies
the object type, key and path. For a direct destination, `node.egress[slot]`
describes the permitted requests. An input left open for each instance appears
in `node.parameters`. The plan records the dependency without obtaining a credential.

A string in `allow` approves HTTPS requests on that exact origin. For a
narrower boundary use `egress(origin + "/api", { methods: ["GET"] })`
in `allow`. A package's complete request must fit inside one approval.
A custom platform supplies one versioned transport for every approved origin.
Its `fetch(request)` returns an Effect and must preserve the destination,
cancellation signal, omitted ambient credentials and manual redirect mode.

An adapter can consume the same binding through

```ts
const catalog = adapter(books, { imports: { service: s.egressReference() }, run: "catalog" });
const configured = provide(catalog, { service: egress(origin + "/api/status") });
```

A trusted adapter uses `yield* providerEnvironment(driver)` inside an invocation.

To supply different credentials to different instances, declare a required input
on the adapter. Install the adapter or an intermediate replica behind an
ontology reference. An ordinary action can then bind the readable account's
egress handle and a typed value when it creates the reference.

```ts
const data = adapter(Directory, {
    run: directoryAdapter,
    imports: { api: s.egressReference(), version: s.string() },
});
const cached = provide(cachedProxy(Directory), { upstream: data });

// Inside the action program. Source.data has type s.ontologyReference(Directory).
createObject("Source", {
    id,
    data: createOntology(cached, { api: lookup(account).access, version }),
});
```

Import `createOntology` and `lookup` from `@party-stack/ontology-spec/program`.
Providing a module’s imports builds its exports. Bind `cached` on the
parent under the ID of `Directory`. At runtime `createOntology` allocates
one logical instance of that ontology. Pass just the definition for a
plain reference, or the provider and its inputs as above. Both forms
emit the same instruction. They never run the module builder again. The release chooses
the implementation. The action writes the reference and its private inputs in
one transaction. Opening it passes the adapter `env.version` and an `env.api`
handle that `egress.open` can use. Multiple callers in the same security
context borrow one active adapter. Sharing a service credential still keeps
different local callers separate. The issuer rechecks access to the stored
reference and its account on use, including on socket traffic.

The private inputs live as long as some object in the issuing ontology holds
the reference. Copies and moves in one transaction preserve the same inputs.
Deleting or replacing the final copy retires them at commit. A replay receipt
cannot revive them. This leaves the child’s storage and any external account
alone. On upgrade, existing inputs are matched to their live owners once.

A package can supply an implementation after the application ships. Use
`moduleSignature` to describe the imports that package can
receive and the ontologies it must export. Supply the signature to `provide`
directly or as the upstream of a proxy or replica. It stays on the import
in the release graph. The host resolves that import when a caller opens
an instance.

```ts
const imports = { api: s.egressReference(), version: s.string() };
const directory = moduleSignature({ imports, exports: { ontology: Directory } });
const app = provide(implementOntology(App), { directory });

// On a Connector object or action parameter, declare a typed choice.
const connector = { id: s.string(), provider: s.moduleReference(directory) };

// In an action program, take the provider from a readable Connector.
const { ontology: data } = instantiate(lookup(connectorRef).provider, {
    api: lookup(account).access,
    version,
});

// The customer packages a replica and its private adapter together.
const customerGraph = build({
    exports: {
        ontology: provide(replica(Directory), {
            upstream: adapter(Directory, { imports, run: directoryAdapter }),
        }),
    },
});

// On the host, after deploying "app".
const approveConnector = Effect.gen(function* () {
    const plan = yield* host.plan("directory-extension", customerGraph, {
        credential,
        for: { deployment: "app" },
    });
    const { name, release, generation } = yield* host.deploy(plan, { credential });
    return { name, release, generation };
});
```

A customer package needs an isolated executor. Its build runs separately
from the host. The host takes a verified release graph and never evaluates
customer build scripts. The authenticated application installer approves
one matching module signature in one generation of the application. The host
checks the combined inputs of the export's fixed dependencies. Here the
private adapter receives `api` and `version`. The host keeps the release
coordinates and the calling row's identity private. Only context fields
declared by the application's export contract can reach the package.
Access requires a current
installation, a readable reference and its underlying grants. Replacing the
adapter invalidates existing references. A new application generation needs
fresh approval. HTTP installers include the same `for` target at review and
activation.

The same import can accept a separately installed owned ontology. For example,
`moduleSignature({ exports: { ontology: Notes } })` accepts either `build(implementOntology(Notes))` or
a packaged `adapter(Notes, ...)` with no additional inputs. Each call to
`instantiate(lookup(bookRef).provider).ontology` creates a distinct instance. The
package can compose owned implementations, bundled adapters, proxies,
replicas and projections. Routers appear in the deployment plan. A package
still opens through an authorized reference. Including a router does not
publish a public endpoint.

An installed package may declare its own module reference. The same
installer reviews the next package with `for: { deployment: "directory-extension" }`
when that deployment contains the new reference. Each approval pins its
immediate consumer. Replacing any ancestor invalidates the chain.

Use instance inputs for network access. Packages cannot select a fixed
destination, native provider, external handler, named or pooled store,
managed installer action, or service identity. Persistent owned providers
can run subscriptions and workflows as their creators. These providers
cannot take instance inputs. Background work receives no session claims and
checks the installation chain on each wake.

Use `moduleSignature({ exports: { directory: s.ontologyReference() } })` when the
schema is unknown. The export name `directory` identifies the binding.
The action selects `instantiate(…).directory`. A reviewed package can supply
a fixed schema or discover it when an account opens. The installer still checks the
exact input types, capabilities and approval for that release. An
explicit schema, even an empty one, requires a matching fixed definition.
For a named dynamic export, the adapter can take its ontology ID from the
export name. The following adapter discovers `directory` and takes no inputs.

```ts
const discovered = build({ exports: { directory: adapter(discoverDirectory) } });
```

Supply an explicit ID for a standalone dynamic adapter, as in
`build(adapter("directory", discoverDirectory))`.

A module reference selects an approved release by name, digest and
generation. Call `instantiate` from the program builder to create an instance
and select its named outputs. The host verifies the entire signature as a unit.
For example, if `Customers` and `Orders` have IDs `"customers"` and `"orders"`,

```ts
const crm = moduleSignature({ exports: { customers: Customers, orders: Orders } });
const office = provide(implementOntology(Office), crm.exports);
const customerGraph = build({
    exports: { customers: implementOntology(Customers), orders: implementOntology(Orders) },
});

// In an Office action with a provider parameter of type s.moduleReference(crm)
const { customers, orders } = instantiate(provider);
return [createObject("Account", { id, customers, orders })];
```

Both references share an ID and the inputs evaluated by that call. Each has
its own ontology, storage, access check and lifetime. A second call gets a new
ID. The action only issues the references it uses. Updating the installed
package invalidates every output of its previous generation. A runtime
package currently exports ontologies with distinct IDs and identical input
contracts. Every output must have a matching binding in one owning ontology.
Use `createOntology` directly for a fixed ontology or adapter.

A function or action can take its HTTP grant from the creating instance
in exactly the same way as an adapter. A concrete `egress(url)` supplies
a fixed destination. A typed `s.egressReference(...)` below binds a
readable account at creation. The caller must continue to have access to
that account. The [isolated Worker test](../durable-object-runtime/test/isolated.test.ts)
covers both path restrictions and revoking a previously opened connection.

```ts
// In the application
const imports = { api: s.egressReference() };
const profile = moduleSignature({ imports, exports: { ontology: Profile } });
const parameters = { provider: s.moduleReference(profile) };
// In the action program
const { ontology: ref } = instantiate(provider, { api: lookup(account).access });

// In the independently built package
const service = implementOntology(Profile, {
    functions: {
        read: {
            imports,
            run: async ({ path }, ctx) => {
                const client = await ctx.egress.open(ctx.env.api);
                return (await client.fetch(path)).text();
            },
        },
    },
});
```

For a remote schema that differs between accounts, supply a stable local ID
to `adapter` and return the same `{ definition, backend }` pair used by a
replica. Discovery runs on first open and fixes the schema for this activation.

```ts
const foundry = adapter("foundry", {
    imports: { api: s.egressReference(), ontologyId: s.string() },
    run: ({ env, egress, user }) =>
        Effect.gen(function* () {
            return yield* makeFoundryAdapter({
                baseUrl: "https://stack.example",
                ontologyId: env.ontologyId,
                egress: yield* egress.open(env.api),
                context: { user },
            });
        }),
});
```

Store `createOntology(foundry, { api, ontologyId })` in an `s.ontologyReference()`
field. Each handle identifies its own target. The action selects the `foundry`
binding, so the field can also hold other providers selected by other actions. Package this entry with
`bundleDeployment`. The host validates the discovered definition and exposes
it when opening the handle. A fixed contract can declare projections at
installation. A discovered contract is available only after resolving its inputs.

In a Dynamic Worker, overlapping watches of one instance share an adapter
activation. The adapter can multiplex them on one socket. Each watch controls
its own demand and cancellation. Registration times out after 30 seconds,
with no timeout for a silent active watch. Closing the last scope releases the
worker and the socket. Other requests run in fresh isolates. Each HTTP upload
and response uses a byte stream capped by the executor's `maxBytes` limit.

### Selecting a reviewed account

An installer can supply a function, action or adapter slot from a property.
The program receives the same `env.api` in both the fixed and selected cases.
Choose a property when the installer knows which account to use. When the account
depends on an argument, query for the object in the handler and open the property
on the result. Both paths use the actor's current view.

```ts
import {
    compose,
    egressAccessModule,
    egressAuthority,
    getObject,
    provide,
} from "@party-stack/ontology/module";

const boundary = egressAuthority("https://data.example/reports");
const { access } = provide(egressAccessModule, {
    reviewers: ["reviewer"],
    destination: boundary,
});
const reports = provide(reader, {
    api: getObject(access, "EgressRequest", "alice").access,
});
const workspace = compose({ id: "reporting", imports: { access, reports } });
```

The platform must separately include the boundary or a larger issuing
authority in `egress.allow`. A URL or `egress(url)` grants direct use only.
An installer can pass `egressAuthority(boundary, { pathPrefix: "/reports/public" })`
to narrow a parent. Only installation inputs can request `s.egressAuthorityReference()`.
The account and its approval live in the shared directory. Alice applies
`request` and a reviewer applies `approve({ recipient: "alice" })`. The
reviewer sees the decision but cannot open the result. The plan and lockfile
contain the selector. A handler opens the property under its caller's policy.
With `runAs` the host instead reads the grant as the service account named
on the installed action. The installer must authenticate as that account.
A service action cannot borrow a personal handle passed when the caller
created an instance. Supply a selected property for the service to read.
Background work uses the subscription owner without borrowing a session.
Revoking and approving again issues a fresh grant. A cached adapter using
the old grant must reopen.

A pending function call pins the issuer behind the selected property, even
through a proxy or composition. Changing its approved destination or the
signing handler's own imports makes that call fail with `ContractChanged`
before it sends a request. Unrelated grants can change independently.

A property such as `access: s.egressReference("saved")` declares an egress
slot on each `Connection`. Bind it on the module that owns the property, for example
`provide(inventory, { saved: egressAuthority(origin + "/api") })`.
The installer can review `plan.nodes[i].egress.saved.issuedBy` to see
which action programs can approve that slot. For example, an application
can limit this action to its administrators through the action policy.

```ts
import { deriveEgress, updateObject } from "@party-stack/ontology-spec/program";

// In the ontology's actionTypes callback, for an optional access property.
const approve = s.actionType({
    parameters: { connection: objectReference("Connection") },
    program: ({ connection }) => [updateObject(connection, { access: deriveEgress("saved") })],
});
```

The platform approves the maximum network access. The installer binds a
specific destination within it. An approval creates a fresh identity for that
binding and owning property. An adapter can capture the resulting reference
as an import. Opening the reference still
requires permission to read the source property, including on subsequent
requests and socket traffic. Changing credentials can leave this grant intact.
Clearing the property and reissuing access, deleting and recreating the row,
or replacing the destination invalidates prior grants. Restoring an old
destination does not restore its earlier approvals. A temporary change in
read policy only suspends access while the row remains unreadable.

To customize forwarding, put a handler on the destination. The issuer owns the
handler. Importing or narrowing the grant preserves that handler.

```ts
const saved = egressAuthority(origin + "/api", {
    methods: ["GET", "POST"],
    requestHeaders: ["x-api-key"],
    handler: {
        source: { objectType: "Connection", property: "access" },
        run: async (request, ctx) => {
            if (request.kind !== "fetch" || !request.source) throw new Error("Expected a connection");
            const key = await readKey(ctx, request.source.primaryKey);
            await request.forward({ headers: { "x-api-key": key } });
        },
    },
});
```

Here `readKey` is the application's credential lookup. Bundle this handler
with the deployment or supply `javascript` and `export` in place of `run`.
The host dispatches each request directly to the packaged handler. It can
read issuer state and use explicitly granted imports. It has no public action
name, action receipt or client-supplied source.

`request.forward` returns the status and public response headers. The
caller receives the last response including its stream. Only bodyless GET
and HEAD requests can be sent again. A WebSocket handler calls
`request.upgrade` and can supply opaque state to request a fresh `check`
on each use. Each rewrite still has to match the approved destination.
[Hosted Connect](../connect/README.md#hosted-connect) implements credential
renewal and socket invalidation this way. A [custom handler](src/egress.test.ts)
can rewrite the path, attach headers and select private subprotocols. The
platform owns the socket. The adapter gets a scoped channel and can multiplex
its watches, send messages and interpret responses. To let a fixed
token-exchange import send an authorization header, set
`requestHeaders: ["authorization"]` on that specific destination.

The issuing ontology attaches the row key when projecting the property.
Control access with the inventory's policy. For example, let a user read an
account's ID and expose the egress property only when an administrator has
set `allowCodeAccess`. Every trusted handler with the same view can use that
property. Give a consumer a projection without the property when it only
needs metadata. Extra objects granted for a function's reads do not authorize
outbound requests.

The consuming module imports the inventory. A saved grant travels with the object.

```ts
const definition = implementOntology(ontology, {
    imports: { inventory },
    functions: { lookup },
});
```

Open a saved handle through the ontology that supplied it.

```ts
const inventory = await ctx.open(ctx.env.inventory);
const [row] = await inventory.query(myAccounts);
if (!row) return "No account";
const account = await inventory.egress.open(row.access);
return (await account.fetch("/api/me")).text();
```

Use `ctx.effect.egress.open` in Effect handlers. The
[Connect example](../ontology/src/connectEgress.test.ts) scopes credentials
to the same tenant as the inventory. The host verifies the readable source
property on open and dispatch, including through compositions and caches.
A handler can call an external service without first opening a data transaction.
Each ontology query uses a fresh snapshot, including any row checks required to
authorize it. Use the backend reader's `snapshot` to group dependent reads.
Connect checks the current account before each outbound request. A streamed
function checks invocation access at entry and rechecks on protected operations.
Already computed values may still arrive after a permission change.

A socket-only binding is
`egress("https://events.example", { methods: [], webSocket: true })`.
The operator approves WebSockets explicitly and supplies
`createWebSocket(url, handshake)` on the platform transport. It returns a scoped
Effect yielding the socket. The transport must use that WSS endpoint and
the supplied handshake without redirects or ambient credentials.
The handler receives a message channel.

```ts
const events = await ctx.egress.open(ctx.env.events);
const socket = await events.webSocket("/activity");
try {
    await socket.send("subscribe");
    return await socket.receive(); // string, Uint8Array or null on a clean close
} finally {
    await socket.close();
}
```

The socket closes with the invocation. Access is checked on send and before
and after each receive. Packaged functions and adapters running inside a
Dynamic Worker use this same channel. Only data frames cross the boundary.
Each invocation can retain up to 64 open ontology, egress and socket handles.
Close sockets when finished, including before reconnecting in a long stream.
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

An `implementOntology` supplies the behavior of one ontology. A `module` builds
named exports from declared imports. Pick the export you want to deploy.
For example, an issue tracker can share its task data with a read-only view.

```ts
import { schema as s } from "@party-stack/ontology-spec";
import { build, implementOntology, module, projected, provide } from "@party-stack/ontology/module";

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

const installed = provide(tracker, { source: implementOntology(tasks) });
const graph = build(installed.preview);
```

`provide` checks the contract before calling the builder. An import can also
require a package version using `{ ontology: tasks, range: "^1.0.0" }`.
Building the preview includes its dependency but exposes only the projected
fields. Deploying two graphs separately creates separate installations.
Use `imports: { source: s.ontologyReference(tasks), http: s.egressReference() }` to require a network
destination too. Supply the concrete `egress(...)` once at assembly and
pass it to the specific implementations or adapters that use it.

Declare a shared ontology contract once when different packages can supply
the same exports. Each implementation can add its own installation inputs.
For example, a remote CRM adapter needs a destination. The application using
the CRM asks only for the ontology.

```ts
import { schema as s } from "@party-stack/ontology-spec";
import { egress, implementOntology, module, moduleSignature, provide } from "@party-stack/ontology/module";
import { Contacts, contactsAdapter } from "./contacts.js";

const CRM = moduleSignature({ exports: { crm: Contacts } });
const local = module(CRM, () => ({ crm: implementOntology(Contacts) }));
const remote = module(CRM, {
    imports: { api: s.egressReference() },
    build: ({ api }) => ({ crm: provide(contactsAdapter, { api }) }),
});

const ownedCRM = provide(local);
const hostedCRM = provide(remote, { api: egress("https://crm.example") });

const app = module({
    imports: { contacts: CRM.exports.crm },
    build: ({ contacts }) => ({ contacts }),
});
const installed = provide(app, { contacts: hostedCRM.crm }); // or ownedCRM.crm
```

`CRM.signature` and `local.signature` have no imports.
`remote.signature` includes the grant that its installer must supply.
Both builders check the returned ontology against the same public declaration.
A builder may add imports but cannot replace those in the declaration.

For installer forms, `module({ imports, exports, build }).signature` is plain data.
Both sides take schema types. A named ontology declaration also pins its
contract. An ID alone lets the installer choose a definition with that ID.
Object reference fields validate the key type. Authorization and object
existence are checked by the receiving ontology when the key is used.
For installation policies, declare `manage: { type: "Expression" }` or
`use: { type: "Expression", optional: true }`. The form receives the
reachable expression IR declarations and can validate the input structure.
The target ontology supplies the fields and bindings for semantic checks.

```ts
const configured = module({
    imports: { source: s.ontologyReference(tasks), reviewer: s.objectReference("User"), limit: s.integer() },
    exports: { source: tasks, reviewer: s.objectReference("User"), limit: s.integer() },
    build: ({ source, reviewer, limit }) => ({ source, reviewer, limit }),
});
const form = JSON.parse(JSON.stringify(configured.signature));
checkModuleInputs(form, { source: implementOntology(tasks), reviewer: "pat", limit: 20 });
```

The same validation runs on assembly. Only top-level resource slots can
receive authority. A stored reference by itself cannot supply a provider.
Source packages may omit `exports` to return authoring helpers. A factory's
code stays on the build machine. For a packaged implementation,
`releaseSignature(release)` describes the unresolved resources and the
exported ontology without running the code. Values have already been
compiled into this release. Bind the remaining providers with `provide`.
Use named ontology contracts for publishing and keep credentials out of
ordinary configuration fields.

Declare the objects a module manages in its build callback. The primary key
is a normal value, so another object can reference it immediately.

```ts
const staff = module({
    build(_, { object }) {
        const team = implementOntology(directory);
        const manager = object(team, "Employee", { id: "lead", managers: [] });
        object(team, "Employee", { id: "dev", managers: [{ account: manager.id }] });
        return { team };
    },
});
const { team } = provide(staff);
```

Use `getObject` to depend on an object without taking over its lifecycle.
The same field syntax works on the result of `object`. A non-key field
describes a read to perform at runtime. It cannot supply a literal at build
time or become part of a managed record.

```ts
const report = implementOntology(reports, {
    functions: {
        officeTimeZone: {
            imports: { zone: s.string() },
            run: (_, { env }) => env.zone,
        },
    },
});
const office = getObject(directoryProvider, "Office", "hq");
const ready = provide(report, { zone: office.settings.timeZone });
```

The release contains a typed path. The host reads that path through the
provider's public projection each time the function or effect action runs.
A missing or inaccessible value prevents invocation. An open adapter checks
for changes to its input before serving cached results. Reopen the adapter
to use the new value. A read-only dependency never enters the installation
inventory. Removing the dependency leaves the source object in place.

For managed objects the host infers dependencies from object references,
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

Handlers open declared imports with `await ctx.open(ctx.env.document)`.
No parent import is implicit. To give a child ordinary workspace access,
declare a workspace import and supply `workspace: self`. For a narrower API
use `projected(self, fields)`. The handler's `parentObject` metadata contains
the referring object type and primary key, or `null` at the root. The metadata
grants no access on its own. A handler that needs only the current title
can query the whole import without constructing a primary key filter.

```ts
const documents = await ctx.open(ctx.env.document);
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
  `implementOntology({ release, exports: { functions: ["label"] } })` to expose
  a smaller public contract from a packaged release. Exports never change the
  dependencies the implementation needs. An unexported reference field cannot
  become a fixed import by narrowing the public schema.
  The [bundler test](../ontology/src/bundle.test.ts) changes code in place
  while retaining the instance address. `encodeGraph` and `decodeGraph` carry
  releases as portable data. Every published ontology needs an ID.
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
- Use the [registry action](#publish-and-install-a-release) for authenticated
  publication. Trusted deployment code can store an immutable graph directly
  with `host.publish(graph)`. `host.deploy(name, graphOrDigest)`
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
