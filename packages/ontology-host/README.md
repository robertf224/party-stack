# @party-stack/ontology-host

Build a complete application, deploy it once, and give the server a binding to
the root ontology. A binding opens a caller's view. From there, the same
`open(reference)` operation follows a reference on a row or a
private dependency supplied to a handler.

## One deployment, many documents

A library has one set of entries per tenant. Each entry holds a reference to an
editor. The entry's action creates an ID. The first open starts the editor.
Here all members of a tenant can read and edit its documents. The
[policy example](src/references.test.ts) restricts rows by owner.

```ts
import { makeHost } from "@party-stack/ontology-host";
import { defineModule, provide, schema as s, type OntologyReference } from "@party-stack/ontology-spec";
import { createOntology } from "@party-stack/ontology-spec/program";
import { field, selectField, sub } from "@party-stack/ontology-spec/query/ir";
import { build } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Runtimes } from "@party-stack/runtime";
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
    context: {
        type: s.struct({ tenant: s.string(), user: s.string() }),
        partition: [["tenant"]],
    },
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

const app = provide(defineModule({ ontology: library }), {
    editor: defineModule({ ontology: editor, version: "1.0.0" }),
});
const graph = build(app);

const program = Effect.gen(function* () {
    const host = yield* makeHost();
    yield* host.deploy("books", graph, { expected: null });
    const books = yield* host.bind("books", library);

    // In a server, supply these values from a verified session.
    const view = yield* books.get({ tenant: "team", user: "sam" });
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

await Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(Runtimes.layer(MemoryRuntime.layer))));
```

The server authenticates the caller before `get`. Never copy a caller's identity
from query arguments or a route parameter. The host checks the context shape
and applies ontology policies within the public exports. Without a policy, a
caller with access to the instance gets its exported surface. The source row
and property must remain readable for the lifetime of the opened view. A copied
reference on another row grants a separate path to the same instance. A guessed
ID grants nothing.

The host uses `context.partition` to separate storage. Omitting it creates one
root authority per deployment. Children inherit the enclosing address and may
subdivide it with their own partitions. Callers sharing rows keep separate
action receipts and replica caches. A child receives only the context fields
its contract declares.

A directory can instead hold a workspace reference on each tenant row. Query
the directory under the verified hostname, then call `directory.open(row.workspace)`.
The workspace and its editors inherit that address. Neither needs a tenant
partition. The [catalog test](../ontology/src/catalog.test.ts) exercises two
tenants and a shared device, including anonymous access to login methods.

Client replicas keep a string `context.user` in their storage key even when
the authority partitions on tenant alone. Use a stable account ID unique
within the source. If your identity uses other fields, scope device storage
to that account explicitly.

Keep the host's scope open while serving. Open a shorter scope for each request
or stream. A released view rejects further use. The local host retains idle
instances for 60 seconds by default. A memory runtime loses data on release.
Use persistent storage for durable deployments.

## Private dependencies in handlers

A fixed dependency has no row selecting an instance. Declare it in `imports`,
supply it with `provide`, then open it through the handler's `env`.
For example, a publishing module can read the same catalog for every book.

```ts
import { moduleInvocation } from "@party-stack/ontology-host";

const publishing = defineModule({
    ontology: s.ontology({
        id: "publishing",
        context: {
            type: s.struct({ tenant: s.string(), user: s.string() }),
            partition: [["tenant"]],
        },
        functions: { entryIds: s.functionSignature({ parameters: {}, returnType: s.list(s.string()) }) },
    }),
    imports: { catalog: { ontology: library, version: "^1.0.0" } },
    functions: { entryIds: { external: "entryIds", version: "1" } },
});
const complete = provide(publishing, { catalog: { ...app, version: "1.1.0" } });

const entryIds = () =>
    Effect.scoped(
        Effect.gen(function* () {
            const { env, open } = yield* moduleInvocation(publishing);
            const catalog = yield* open(env.catalog);
            const { entries } = yield* catalog.backend.query({
                select: [
                    sub("entries", {
                        from: { source: { objectType: "Entry" }, binding: "e" },
                        select: [selectField("id", field("e", "id"))],
                    }),
                ],
            });
            return (entries as { id: string }[]).map((row) => row.id);
        })
    );

const install = Effect.gen(function* () {
    const host = yield* makeHost({
        functions: { externalFunctions: { entryIds: { version: "1", run: entryIds } } },
    });
    return yield* host.deploy("publishing", build(complete));
});
```

The handler's `context` contains the authenticated fields declared by its ontology.
Its `env` contains private references supplied by the host. The two can use
the same names independently. A private reference belongs to that invocation. It cannot be reconstructed
by copying its fields, sent to another caller, or used after leaving that
invocation. A reference-valued property already declares a dependency by
ontology ID. Adding an import with that ID can specify a contract and version
range, but access still requires a readable property.

[Game sessions](src/composition.test.ts) show a handler opening both kinds.
Use `shared("leaderboard", scores)` to share an instance across games in one
root partition. Using the same code twice otherwise creates independent state.
`cachedProxy(contract)` adds a read cache with upstream-confirmed writes.
`bindingReader(view)` lets the planner query several authorized views.

## Combining sources

The [document editor](src/editor.test.ts) presents one public ontology using
`compose({ ontology: editor, imports: { document, writing, cursors } })`.
Supply `document: referenceSource(document)` to read selected fields from the
exact row holding the editor reference. The editor cannot select another
document. The other imports own text runs and cursor positions. Each action
runs on one source. A separate, revision-checked save writes searchable content
to the library. Coordinate retries explicitly when a workflow crosses sources.

Use `storage: "memory"` on the cursor module for presence that expires when
the local instance exits. It supports querying and watching without a replay
journal. This controls the host's storage. Configure offline pins separately.

## Build and roll out

- Use `buildModule` to package one owned leaf. `build` accepts modules and packaged
  leaves and deduplicates identical bundles in a verified graph. Package inline
  TypeScript as a leaf before composing it. Use
  `defineModule({ release, exports: { functions: ["label"] } })` to expose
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
- Declare an external implementation with `defineModule({ ontology, external: true })`.
  Configure `makeHost({ providers: { [ontology.id]: driver } })` on the target.
  The host pins the driver's version when you deploy. Changing that version
  requires another deployment even if the portable graph is unchanged.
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
  to measure hosted lookups with a synthetic provider. The `moduleInvocation`
  measurement isolates repeated import checks inside a handler and excludes
  the first call, database reads and network time.
