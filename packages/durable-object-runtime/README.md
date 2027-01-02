# @party-stack/durable-object-runtime

Host a Party Stack runtime in a SQLite-backed Durable Object. The root export
`makeDurableObjectRuntime` supplies Tables, bytes, capacity and a scheduler that
shares one native alarm. It works with owned backends and replicas.

## Migrating from @party-stack/durable-object-ontology-storage

- Install `@party-stack/durable-object-runtime` and change storage imports to
  `@party-stack/durable-object-runtime/storage`.
- Import `OntologyDurableObject` from `@party-stack/durable-object-runtime/alchemy`.
  The resource still hosts an owned ontology and uses R2 for attachment bytes.
- For a custom host, replace `makeAlchemyOntology` or `makeDurableObjectOntologyStorage`
  with `makeDurableObjectRuntime` and `makeOwnedBackend` as shown below. Read blobs
  from `backend.blobs` and call `backend.collectGarbage()` for a manual pass.
- Keep your resource name, object IDs, ontology ID and R2 bucket unchanged.
  They identify the existing data.

## Storage composition

The `/storage` entry point provides:

- `sqlLayer(state.storage)`: Effect `SqlClient` over DO SQLite and native transactions.
- `makeR2Bytes` / `r2BytesLayer`: `BlobBytes` backed by Alchemy's `ReadWriteBucketClient`.
- `destroyDurableObjectOntologyStorage`: whole-installation destruction, after the
  caller closes every storage user inside an exclusive lifecycle gate.

For an owned backend with R2, pass the result of
`makeR2Bytes({ bucket, installationId, ontologyId })` as `bytes` to
`makeDurableObjectRuntime` in the example below. The runtime supplies Tables
and bytes to the backend. Use the same ontology ID as its namespace.
This package targets `alchemy@2.0.0-beta.87` with `@alchemy.run/cloudflare`, and Effect 4.1.

## Hosting a runtime

Acquire one runtime for the lifetime of a SQLite-backed object. Use its scheduler
for every subsystem that needs the object's alarm. The constructor must install
the complete set of sources before starting the scheduler. The following example
assumes an application definition named `ir`.

```ts
import { makeDurableObjectRuntime } from "@party-stack/durable-object-runtime";
import { makeOwnedBackend } from "@party-stack/ontology-backend/owned";
import { exclusiveOwnerLiveness } from "@party-stack/ontology-storage/blobs";
import { Runtime } from "@party-stack/runtime";
import { DurableObject } from "cloudflare:workers";
import { Effect, Scope } from "effect";

const open = (state: DurableObjectState) =>
    Effect.gen(function* () {
        const runtime = yield* makeDurableObjectRuntime({
            storage: state.storage,
            owner: state.id.toString(),
            namespace: "notes",
        });
        const backend = yield* makeOwnedBackend({
            ir,
            ownerLiveness: exclusiveOwnerLiveness(state.storage),
        }).pipe(Effect.provideService(Runtime, runtime));
        yield* runtime.scheduler.start;
        return { runtime, backend };
    });

export class Notes extends DurableObject {
    private readonly scope = Effect.runSync(Scope.make());
    private readonly host = this.ctx.blockConcurrencyWhile(() =>
        Effect.runPromise(open(this.ctx).pipe(Scope.provide(this.scope)))
    );

    override async alarm() {
        await Effect.runPromise((await this.host).runtime.scheduler.wake);
    }
}
```

A write that moves a deadline calls `yield* runtime.scheduler.refresh` inside
`runtime.tables.withTransaction(...)`. The SQL bridge binds the object's native
transaction to the Effect context. The scheduler reads and stages the new alarm
in that same transaction. Rollback restores both the rows and the previous alarm.
Startup reconciles the slot against registered sources, replacing stale alarms.
Keep deadline reads local to those Tables. External IO such as R2 writes stays
outside the transaction. Make a pass safe to repeat.

The runtime uses inline SQLite bytes when `bytes` is omitted. Use the same byte
store on every activation. Supply `encryptionKeyring` for encrypted properties.
The optional `storageLimitBytes` lets `runtime.capacity.storage` estimate remaining
SQLite space from the database size. It excludes R2 and enforces no quota.
The host owns the whole alarm slot.
Closing its scope detaches delivery and preserves any pending native wake.

## Alchemy construction

`@party-stack/durable-object-runtime/alchemy` provides a DO resource factory:

```ts
import { Bucket } from "@alchemy.run/cloudflare/R2/Bucket";
import { OntologyDurableObject } from "@party-stack/durable-object-runtime/alchemy";
import { authenticateRequest } from "./authorization.js";
import { ir } from "./ontology.js";

export const Notes = OntologyDurableObject("Notes", {
    ir,
    bucket: Bucket("Attachments"),
    authenticate: authenticateRequest,
    dangerouslyAllowInternalAccess: true, // Authenticated internal service peer.
});
```

Yield `Notes` in your Alchemy Worker's initialization to obtain its namespace, then
forward requests with `notes.getByName("primary").fetch(request)`. Alchemy registers
the binding and exported DO class; application code does not extend DurableObject.
The factory supplies native SQL/R2 storage, the owned backend, authenticated Effect
RPC, a stable encryption key provisioned through Alchemy/Cloudflare Secrets Store,
and a bounded hourly GC alarm. `authenticateRequest(request)` returns an Effect
containing the IR context (or `{}` for an internal service with no declared context),
and fails when credentials are invalid. Omit `dangerouslyAllowInternalAccess` and declare an IR policy for
public caller access. `dangerouslyAllowInternalAccess: true` adds endpoint-wide diagnostics
and administrative commands; a synchronous `(context) => boolean` can restrict them
to selected callers. IR policy, context binding and action checks always apply. Without
a policy, this explicit opt-in also exposes raw backend capabilities.
`ontologyId` defaults to the resource name; each DO instance has isolated SQL state
and its own R2 key prefix.

By default, clients can make ordinary queries and apply actions. Set
`enableRealtime: true` to also expose authorized watches, change reads and
replication sessions. This setting has no effect on the GC alarm.

Options may also be an Effect resolved during Alchemy initialization, for example to
read `Config.Redacted` and construct the authorization function. `context`, `mutators`
and `functions` pass through to the shared backend. Optional `gc` settings are
`intervalMs`, `orphanGraceMs` and `limit`. The factory always schedules collection.
For a one-off operation, use the low-level runtime and call `backend.collectGarbage()`
without starting the scheduler.
Supply `encryptionKeyring` to override the default key service. The generated 256-bit
key is retained in Alchemy deployment state and Cloudflare Secrets Store; protect both.
Do not replace/delete it while retaining ciphertext without a key-rotation plan.
There is no automatic rotation yet. The runtime imports it with WebCrypto as a
non-extractable AES-GCM key.

The default orphan grace is one hour. Reconstruction uses persisted GC progress.
The first activation after migration starts the new interval if there is no progress
row yet.

The [complete Alchemy example](./examples/alchemy/alchemy.run.ts) adds a forwarding
Worker and Stack. For a custom replica or proxy, use the same runtime with the
corresponding backend and server. Start the scheduler after installing sources and
await `runtime.scheduler.wake` in the object's handler. The Alchemy resource handles both
steps for an owned server.

Rows, attachment references, ID mappings, receipts, and journal entries share SQL
transactions. R2 IO uses the common write/delete intents. An action validates its
attachments and writes references transactionally, so GC either observes the
reference or wins first and the action fails. Fresh unreferenced uploads have the
shared one-hour grace period. There is no additional upload lease or GC mutex.

DO-exclusive ownership lets recovery identify owners from a previous incarnation;
it does not infer death from an elapsed timeout. Other platforms must supply their
own liveness proof or conservatively retain unknown owners.

R2 writes stream with a known length. Reads currently materialize a Blob;
range caching, resumable uploads and direct byte grants remain future work.

## Local verification

```sh
pnpm exec vp run -F @party-stack/durable-object-runtime test
pnpm --filter @party-stack/durable-object-runtime dev:fixture
```

The inline SQLite fixture routes ontologies to separate DOs. Workerd/Miniflare
conformance tests also exercise the real Alchemy R2 clients. They do not deploy or
provision Cloudflare resources.

## Supplying keys and rotating them

The default generated key is convenient for initial setup. To own its lifecycle,
supply pre-provisioned Alchemy Secrets Store resources instead:

```ts
export const Notes = OntologyDurableObject("Notes", {
    ir,
    bucket: Bucket("Attachments"),
    authenticate: authenticateRequest,
    dangerouslyAllowInternalAccess: true, // Authenticated internal service peer.
    encryptionKeys: {
        active: "2026-11",
        secrets: {
            "2026-10": OldEncryptionSecret,
            "2026-11": NewEncryptionSecret,
        },
    },
});
```

Each value is a Secret resource or an Effect that resolves one, using Alchemy's
ordinary `Secret(...)` construction or `Secret.ref(...)` for an existing resource.
Secret values must contain 32 random bytes encoded as 64 hexadecimal characters.
The IDs in this map are persisted in ciphertext envelopes. All keys are read and
imported when an instance initializes; active must name a configured key. An
application can alternatively supply the lower-level `encryptionKeyring`; these
two options are mutually exclusive. Supplied keys do not create the default
Random/Secret resources.

A rotation is an explicit rollout: provision a new secret, deploy readers with
both keys while writes still use the old ID, then switch active to the new ID.
Re-encrypt current rows through ordinary journaled storage transactions in bounded
batches. Retain old keys while retained journal/outbox data, offline clients or
backups still require their ciphertext. Remove the old key only after that
retention/migration decision. Restart/reconstruct instances to load a changed key
configuration. There is no automatic row migration or key retirement.

Do not overwrite a secret's value while keeping its key ID. Alchemy should manage
the supplied resources consistently; updating a generated resource manually can
be undone by a later deployment. The first transition away from the default must
also preserve its existing v1 key/resource until its ciphertext is retired. Use
Alchemy's resource move/retention mechanisms when changing infrastructure ownership.

## Host a module leaf

Use `@party-stack/durable-object-runtime/hosting` to place a single owned module
behind a private Durable Object binding. The calling Worker runs the
[host](../ontology-host/README.md). A verified caller opens the library and
follows a readable pad reference. The host computes the partition and calls
`getByName(partition.namespace)`. Two editors of one tenant's document reach
the same object. Another document or tenant gets a different object.

1. Build the owned release with `buildModule`. Declare the public leaf with
   `adapter(implementOntology(pad, { imports }), "pad")` and supply its
   dependencies with `provide`. For a contract with ID `"pad"`, register
   `providers: [adapterProvider("pad", durableObjectProvider(env.PADS, release))]` on the host.
   Pass the same module release that the object serves. The host verifies
   it, pins its ID and shows the function and action imports during review.
   For an action with `runAs`, authenticate the installation as that same
   service account on both ends. The issuing Worker resolves property grants
   from the verified action name. The guest cannot supply an account ID.
   An object handler can call
   `providerEnvironment({ imports })`, then `open(env.upstream)`.
   Each fixed import has a request-scoped RPC capability. Opening the object
   leaves its private imports idle until a handler uses them. The handler
   can also call `open(row.notes)` on a stored reference. The host
   verifies the source property using the object's current read transaction,
   so a handler does not wait on a second request to its own object.
2. In the object constructor, use `state.blockConcurrencyWhile` for the local
   installation. Keep the Effect scope for the object's lifetime. Pass
   `{ objectId: state.id.toString(), storage: state.storage, release }` to
   `makeDurableObjectEndpoint`. Install on cold start even if the first event is
   an alarm. Have `alarm()` run the returned `alarm` effect.
3. Forward the private `ontology(request, invocation)` RPC to the endpoint.
   Only trusted Workers may supply the invocation. Never build it from public
   headers. The endpoint checks the object ID, release, contract and
   declared dependency contracts and versions, including targets selected by
   a row. It applies its own policy to each caller. Deploy compatible Worker
   and object versions together. An older object rejects a different release ID.

Enable [`enable_abortsignal_rpc`](https://developers.cloudflare.com/workers/configuration/compatibility-flags/#pass-abortsignal-over-rpc)
when required by your compatibility date. Forwarding the streaming Request
over Workers RPC includes the abort signal.

A trusted module function in the object can use the same egress references
as a local function. Supply a fixed grant at assembly time with
`request: { imports: { directory }, run }` on the owned implementation or
`adapter(reader, "remote", { imports: { directory } })` on the hosting Worker.
For access through a stored account, declare `egressReference("saved")` on the
property and bind that slot to a provider that checks the account. Use the
inventory policy and projection to limit which handles are visible to the caller.
The calling
Worker owns the destination, credentials and request limits.

```ts
// Inside the object's module function
if (mode === "fixed") {
    const directory = await ctx.egress.open(ctx.env.directory);
    return (await directory.fetch("/api/profile", { method: "POST", body: "hello" })).text();
}
const inventory = await ctx.open(ctx.env.inventory);
const [account] = await inventory.query(accounts);
if (!account) return "No account";
const client = await inventory.egress.open(account.egress);
return (await client.fetch("/api/profile")).text();
```

The private RPC sends the original path to the host for validation. Each use
rechecks the source through the caller’s ordinary read policy, even when the
function has extra read access. The handle expires with the function.
Public ontology sessions can read authorized properties. Only trusted handlers
can use them for egress. With `webSocket: true` on a binding, the Worker
keeps the socket and forwards text and binary frames over private RPC. Deploy the Worker and Durable Object together when adding this capability.
See the [function](test/egressFixture.ts) and [host setup](test/hostingEgress.test.ts).

See the [contract and owned implementation](test/pad.ts), the complete
[Durable Object](test/hosted.ts) and the [workerd tests](test/hosting.test.ts)
for eviction, cold alarms, tenant isolation and rejected calls. The workspace
test also exposes one public binding while its editor and read cache share a
private, document-keyed object.

## Activate subscriptions

Pass the authenticated installer ID as `installedBy` to `makeDurableObjectEndpoint`
when deploying a release with managed objects. A cold start of the same release
can reuse the saved ID. Each subscription runs as its creator. A workflow uses
the account that submitted its action. The host checks policy on reads and
writes. Only the account ID survives a wake. Declare `user` as an object
reference to require a live account, and read its current permissions in policy.

Expose `openExport(workflowOntology, verifiedUserId)` to trusted server code for a read-only
view of the user's runs. The endpoint installs its sources before starting
the scheduler, including on an alarm wake. Return the endpoint's `alarm`
effect from the object's alarm handler and await completion.
The [hosted example](test/hosted.ts) uses a service identity to install a
subscription that calls an action interactive callers cannot invoke.

## Open upstream WebSockets

Use `workerWebSocket()` on a Workers platform approved for a specific origin.
The host restricts the request to the released grant, checks access and supplies
authentication. The transport upgrades the HTTPS request with manual redirects.

```ts
import { workerWebSocket } from "@party-stack/durable-object-runtime";
import { egress } from "@party-stack/ontology-spec";

const network = {
    version: "1",
    allow: [egress("https://events.example/api", { webSocket: true })],
    createWebSocket: workerWebSocket(),
};
```

Pass `egress: network` to `Platform.layer`. Keep the socket inside the
instance that owns it and close it on the last watch. Cloudflare supports
[hibernation for incoming WebSockets](https://developers.cloudflare.com/durable-objects/best-practices/websockets/).
An outbound subscription needs active compute while connected. Store durable
progress separately and arrange for a webhook or alarm if the object must
resume after eviction.

## Isolate JavaScript

A hosting Worker can provide a loader to execute bundled handlers and adapters.
For example, set `"worker_loaders": [{ "binding": "LOADER" }]` in the Worker
configuration. The [workerd test](test/isolated.test.ts) also enables
`nodejs_compat` and `enable_abortsignal_rpc`.

```ts
import { workerExecutor } from "@party-stack/durable-object-runtime";
import { MemoryRuntime, Platform } from "@party-stack/runtime";

const platform = Platform.layer(MemoryRuntime.layer, {
    executor: workerExecutor({ loader: env.LOADER, compatibilityDate: "2026-08-27" }),
});
```

Choose storage separately. Each invocation gets an isolated worker without
ambient outbound access. Only the provided ontology and egress calls cross
the boundary. Defaults are 100 ms of CPU, 15 seconds for a finite call or
opening and closing a stream, 32 callbacks and 1 MiB per transfer. The callback
budget renews when the consumer takes a stream item. Outstanding requests and
unread response bodies still count against the limit. Release the scope when
finished to close outstanding calls, sockets and the worker. Use a trusted loader only for code that may run in the host.
