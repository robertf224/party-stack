# @party-stack/ontology-host

Run an ontology in the same process, behind a transport, or through another
provider. The host chooses an implementation and owns its lifetime. A binding
gives application code access to one deployment. A server can expose that
binding over HTTP or a worker port.

## One deployment, many documents

Each tenant gets its own storage owner. Editors of the same document share an
authority. A different document has its own rows, action receipts and scheduler.
The same code can serve both.

```ts
import { makeHost } from "@party-stack/ontology-host";
import { defineModule, schema as s } from "@party-stack/ontology-spec";
import { build } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Runtimes } from "@party-stack/runtime";
import { Effect } from "effect";

const fields = { id: s.string(), text: s.string() };
const document = s.ontology({
    id: "example.document",
    context: { type: s.struct({ tenant: s.string(), user: s.string() }) },
    objectTypes: { Line: s.objectType({ primaryKey: "id", properties: fields }) },
    actionTypes: ({ createObject }) => ({
        append: s.actionType({
            parameters: fields,
            program: ({ id, text }) => [createObject("Line", { id, text })],
        }),
    }),
});
const documents = { ontology: document, params: { document: s.string() } };
const module = defineModule({ ...documents, key: ["tenant"] });
const graph = build(module);

const program = Effect.gen(function* () {
    const host = yield* makeHost({
        // A fixed grant for this example. Use the authenticated session and
        // your actual document permissions in a service.
        authorize: ({ principal, params }) =>
            Effect.succeed(
                principal.tenant === "team" && principal.user === "sam" && params.document === "draft"
            ),
    });
    // Typically invoked once by trusted deployment code.
    const digest = yield* host.publish(graph);
    yield* host.deploy("editor", digest, { expected: null });

    // Give the application only this binding. Each get checks the current
    // release, the verified caller, and the validated document selector.
    const editor = yield* host.bind("editor", documents);
    const view = yield* editor.get({ tenant: "team", user: "sam" }, { document: "draft" });
    return yield* view.backend.applyAction({
        name: "append",
        id: "write-1",
        parameters: { id: "line-1", text: "Hello" },
    });
});

await Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(Runtimes.layer(MemoryRuntime.layer))));
```

Keep the host's scope open for the service lifetime. Use a shorter scope for
each request, stream or background job. A released view rejects further use.
The host retains idle instances for 60 seconds by default. A memory runtime
loses its data when released. Use persistent storage for offline work or durable
deployments.

The **key** comes from trusted context. The **params** select an instance inside
that ownership boundary. Both accept strings, booleans and integers. For a nested
key use `key: [["account", "tenant"]]`. Omitting both creates one root authority
per deployment. A replica also includes the original principal in its cache key.
The ontology's `context.partition` remains the data partition used by downstream
replicas. Never accept the principal from a route parameter or a query body.

## Open an instance through a property

When access follows a row, put an `ontologyReference` on that row. Here a
library owns the entries and each entry can open its own document. The
`document` definition above supplies the type and implementation.

```ts
import { createOntology } from "@party-stack/ontology-spec/program";

const library = s.ontology({
    id: "example.library",
    context: { type: s.struct({ tenant: s.string(), user: s.string() }) },
    objectTypes: {
        Entry: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), draft: s.ontologyReference(document) },
        }),
    },
    actionTypes: ({ createObject }) => ({
        add: s.actionType({
            parameters: { id: s.string() },
            program: ({ id }) => [createObject("Entry", { id, draft: createOntology(document) })],
        }),
    }),
});
const catalog = defineModule({
    ontology: library,
    key: ["tenant"],
    references: [defineModule({ ontology: document })],
});
```

The action allocates an ID. The first `view.ontologies.open(entry.draft)`
starts the document. Pass the reference from a query so the host can verify
the exact property under the current principal. Apply the library's read
policy to the entries and authorize both modules. Copying a readable handle
to another entry shares the document within that library. Losing access to
one entry invalidates that path even if the other stays readable.

[The editor example](src/editor.test.ts) uses `compose` to read selected
fields of the containing document via `fromParent`, durable text from one
import and cursors from another. A query can span these sources. Each action
runs on one source. `storage: "memory"` discards cursors when the host
instance exits. Use a committed live query for presence and request offline
coverage for text separately if the device should never cache cursors.

## Supply a dependency

A module imports a contract. The caller decides whether to provide local storage,
a versioned provider or a read cache. Only the root needs a public endpoint.

```ts
import { provide, replicated, requirements, shared } from "@party-stack/ontology-spec";

const workspace = defineModule({
    ontology: s.ontology({
        id: "example.workspace",
        context: { type: s.struct({ tenant: s.string(), user: s.string() }) },
    }),
    key: ["tenant"],
    imports: { writer: documents, preview: documents },
});

const authority = shared("documents", module);
const preview = provide(replicated(documents), { upstream: authority });
const app = provide(workspace, { writer: authority, preview });
const outstanding = requirements(app); // []
const release = build(app);
```

`provide` can fill a subset of imports. `requirements` lists unfilled paths,
including those below a supplied module. `build` requires the whole graph. It
rejects cycles, changed parameter types and incompatible exports. It compares
exact public signatures including ontology identity. Use
`exports: { objectTypes: { Line: ["id", "text"] }, actionTypes: ["append"] }`
to publish only those members. Include primary keys and referenced object types.
`exportedOntology(ir, selection)` derives the contract and omits policy,
action implementation and bound inputs.

A provider implements a module with `provider: { name, version }`. Supply matching
`providers[name]` to the host. Its `open(request)` receives the verified caller,
selected instance, storage partition and bindings for declared imports. It returns
an ontology backend in the caller's scope. An implementation that owns expensive
local resources can use `makeInstancePool` to share them by a trusted key.
External providers must implement the contract they advertise and isolate any
caller-specific state. Credentials and provider configuration stay at the host.

Native handlers can use the same bindings without passing a host through every call.

```ts
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { moduleBindings } from "@party-stack/ontology-host";

const readDraft = Effect.scoped(
    Effect.gen(function* () {
        const { preview } = yield* moduleBindings(workspace);
        const draft = yield* preview.get({ document: "draft" });
        return yield* draft.backend.query(objectSubset("Line"));
    })
);
```

The child inherits the caller. Each call checks the parent and child permissions.
An instance grant allows the published surface if the ontology has no policy.
With a policy the visible fields and actions are the intersection of its grants
and the exports. A narrower schema is useful even for a trusted caller. Policy
can further restrict rows and fields per caller. A cache hit still checks access.
`bindingReader(view)` lets the query planner join multiple authorized sources.

A use of a module normally gets its own storage under its parent. Reusing source
code or a release digest does not combine state. `shared("documents", module)`
explicitly roots both uses at the deployment's tenant, including when an
intermediate module selects a document. Selectors on the shared module still
apply. Changing a shared name or moving an import changes the storage address.
Plan data movement before renaming either.

`replicated(contract)` is a read-through cache with upstream-confirmed writes.
An offline device needs a local replica with its own outbox. A call across two
authorities is two operations. Use stable invocation IDs for retries and account
for partial completion.

## Build and roll out

- Use `buildModule` to package one owned leaf. `build` accepts modules and packaged
  leaves and deduplicates identical bundles in a verified graph. Package inline
  TypeScript as a leaf before composing it. Use
  `defineModule({ release, key: ["tenant"], exports: { functions: ["label"] } })`
  to mount a packaged release with instance keys or a smaller public contract.
  The [bundler test](../ontology/src/bundle.test.ts) changes code in place
  while retaining the instance address. `encodeGraph` and `decodeGraph` carry
  releases between trusted processes. Every published ontology needs an ID.
- `host.publish(graph)` stores an immutable graph. `host.deploy(name, graphOrDigest)`
  checks providers and function resolvers, then advances the active generation.
  Configure JavaScript loading only for trusted artifacts. Keep the full graph
  private. It contains implementations, history and private definitions.
- Set `expected` to `null` for a new installation or to the generation returned
  by `host.current(name)` for a conditional update. Reapplying the current release
  leaves its generation alone. A new version must support migrations from older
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
                        context: { userId },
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
  to measure hosted lookups with a synthetic provider, outside database and network time.
