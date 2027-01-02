import {
    queryData,
    readObjects,
    objectExecutor,
    BackendError,
    makeOntologyBackend,
} from "@party-stack/ontology-backend";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { adapterProvider } from "@party-stack/ontology-host";
import { makeHost, type BackendAdapter } from "@party-stack/ontology-host";
import { providerEnvironment } from "@party-stack/ontology-host/projection";
import { makeOntologyServer } from "@party-stack/ontology-server";
import { makeOntologyLocalClient } from "@party-stack/ontology-server/rpc/local";
import {
    adapter,
    implementOntology,
    provide,
    cachedProxy,
    schema as s,
    type OntologyReference,
} from "@party-stack/ontology-spec";
import { createOntology, deleteObject } from "@party-stack/ontology-spec/program";
import {
    user as currentUser,
    field,
    selectField,
    sub,
    literal,
    ne,
    exists,
    eq,
} from "@party-stack/ontology-spec/query/ir";
import { build, buildModule } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { evictDurableObject, runInDurableObject, runDurableObjectAlarm } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Deferred, Effect, Fiber, Scope } from "effect";
import { expect, it } from "vite-plus/test";
import { durableObjectProvider } from "../src/hosting.js";
import { contract, document, imports, notes, release, pad } from "./pad.js";
import type { HostedPad } from "./hosted.js";

const namespace = (env as unknown as { HOSTED_PAD: DurableObjectNamespace<HostedPad> }).HOSTED_PAD;
const library = s.ontology({
    id: "library",
    user: s.string(),
    context: { type: s.struct({ tenant: s.string() }) },
    objectTypes: {
        Page: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), pad: s.ontologyReference(contract) },
        }),
    },
    actionTypes: ({ createObject, objectReference }) => ({
        add: s.actionType({
            parameters: { id: s.string() },
            program: ({ id }) => [createObject("Page", { id, pad: createOntology(contract) })],
        }),
        remove: s.actionType({
            parameters: { page: objectReference("Page") },
            program: ({ page }) => [deleteObject(page)],
        }),
    }),
    policy: {
        objects: {
            select: [
                sub("pages", {
                    from: { source: { objectType: "Page" }, binding: "p" },
                    where: ne(currentUser(), literal("guest")),
                    select: ["id", "pad"].map((key) => selectField(key, field("p", key))),
                }),
            ],
        },
        actions: ["add", "remove"].map((actionType) => ({
            actionType,
            check: ne(currentUser(), literal("guest")),
        })),
    },
});
const comments = implementOntology(notes, { version: "3.1.0" });
const padModule = provide(adapter(implementOntology(contract, { imports }), "pad"), {
    notes: comments,
});
const localPad = provide(padModule, { upstream: implementOntology(document, { version: "1.2.0" }) });
const pages = {
    select: [
        sub("pages", {
            from: { source: { objectType: "Page" }, binding: "p" },
            select: ["id", "pad"].map((key) => selectField(key, field("p", key))),
        }),
    ],
};
const routed = build(provide(implementOntology(library), { pad: localPad }));
const rows = objectSubset("Run");

it("hosts one object per tenant and document, including after eviction and alarm delivery", async () => {
    const names: string[] = [];
    const provider = durableObjectProvider(
        {
            getByName: (name) => {
                names.push(name);
                return namespace.getByName(name);
            },
        },
        release
    );
    const installation = crypto.randomUUID();
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const platform = yield* Platform;
                const disk = yield* Effect.scope;
                const start = makeHost({ providers: [adapterProvider("pad", provider)] }).pipe(
                    Effect.provideService(Platform, {
                        acquire: (partition) => Scope.provide(platform.acquire(partition), disk),
                    })
                );
                const ref = yield* Effect.scoped(
                    Effect.gen(function* () {
                        const host = yield* start;
                        yield* host.deploy(installation, routed);
                        yield* host.deploy(installation + "-two", routed);
                        const one = yield* host.bind(installation, library);
                        const two = yield* host.bind(installation + "-two", library);
                        const pads = (tenant: string) => (tenant === "one" ? one : two);
                        const create = Effect.fnUntraced(function* (tenant: string, id: string) {
                            const home = yield* pads(tenant).get({ tenant, user: "alice" });
                            yield* home.backend.applyAction({ name: "add", id, parameters: { id } });
                            const result = yield* queryData(home.backend, pages);
                            return (result.pages as { id: string; pad: OntologyReference }[]).find(
                                (row) => row.id === id
                            )!.pad;
                        });
                        const a = yield* create("one", "a");
                        const b = yield* create("one", "b");
                        const c = yield* create("two", "a");
                        const open = (tenant: string, user: string, ref: OntologyReference) =>
                            Effect.flatMap(pads(tenant).get({ tenant, user }), (home) => home.open(ref));
                        expect(yield* Effect.isFailure(open("one", "guest", a))).toBe(true);
                        expect(names).toHaveLength(0);
                        const first = yield* open("one", "alice", a);
                        const peer = yield* open("one", "bob", a);
                        const other = yield* open("two", "alice", c);
                        const separate = yield* open("one", "alice", b);
                        expect(first.backend.sourceId).toBe(peer.backend.sourceId);
                        expect(first.backend.sourceId).not.toBe(other.backend.sourceId);
                        expect(first.backend.sourceId).not.toBe(separate.backend.sourceId);
                        expect(new Set(names).size).toBe(3);
                        expect(names[0]).toBe(names[1]);
                        expect(names[0]).not.toContain("alice");
                        const append = (text: string) => ({
                            id: "same",
                            name: "append",
                            parameters: { id: "1", text },
                        });
                        yield* Effect.all(
                            [
                                first.backend.applyAction(append("red")),
                                other.backend.applyAction(append("blue")),
                            ],
                            { concurrency: "unbounded" }
                        );
                        expect((yield* readObjects(peer.backend, rows)).rows).toMatchObject([
                            { key: "1", value: { id: "1", text: "red", author: "alice" } },
                        ]);
                        // The caller owns the receipt, even when the two editors share one object.
                        yield* peer.backend.applyAction({
                            ...append("gold"),
                            parameters: { id: "2", text: "gold" },
                        });
                        expect((yield* readObjects(first.backend, rows)).rows).toHaveLength(2);
                        expect((yield* readObjects(separate.backend, rows)).rows).toEqual([]);
                        expect((yield* readObjects(other.backend, rows)).rows[0]?.value.text).toBe("blue");
                        return a;
                    })
                );
                const stub = namespace.getByName(names[0]!);
                yield* Effect.promise(async () => {
                    const alarm = await runInDurableObject(stub, (_, state) => state.storage.getAlarm());
                    expect(alarm).toBeTypeOf("number");
                    await evictDurableObject(stub);
                    expect(await runDurableObjectAlarm(stub)).toBe(true);
                    expect(await runInDurableObject(stub, (_, state) => state.storage.getAlarm())).toBeTypeOf(
                        "number"
                    );
                    await evictDurableObject(stub);
                });
                const host = yield* start;
                const pads = yield* host.bind(installation, library);
                const home = yield* pads.get({ tenant: "one", user: "bob" });
                const again = yield* home.open(ref);
                yield* again.backend.applyAction({
                    name: "append",
                    id: "same",
                    parameters: { id: "2", text: "gold" },
                });
                expect((yield* readObjects(again.backend, rows)).rows).toMatchObject([
                    { value: { text: "red", author: "alice" } },
                    // This write can only come from the service user on a cold alarm wake.
                    { value: { text: "acknowledged", author: "bob" } },
                ]);
                const append = (id: string, text: string) =>
                    again.backend.applyAction({ id, name: "append", parameters: { id, text } });
                const coldWake = Effect.promise(async () => {
                    await evictDurableObject(stub);
                    expect(await runDurableObjectAlarm(stub)).toBe(true);
                });
                yield* append("3", "hold");
                yield* coldWake;
                yield* coldWake;
                const third = Effect.map(
                    readObjects(again.backend, rows),
                    ({ rows }) => rows.find((r) => r.key === "3")?.value.text
                );
                expect(yield* third).toEqual("hold");
                expect(yield* Effect.promise(() => stub.workflowStatuses("service"))).toEqual(["waiting"]);
                expect(yield* Effect.promise(() => stub.workflowStatuses("bob"))).toEqual([]);
                yield* append("approval", "accept");
                yield* coldWake;
                // The approval action and a durable checkpoint must survive
                // independent of the request, the watcher and the JS heap.
                expect(yield* third).toEqual("acknowledged!");
                const reviews = Effect.map(readObjects(again.backend, objectSubset("Credit")), ({ rows }) =>
                    rows.filter((r) => r.key === "review/3").map((r) => r.value.author)
                );
                expect(yield* reviews).toEqual(["service"]);
                yield* Effect.promise(() => evictDurableObject(stub));
                expect(yield* Effect.promise(() => stub.workflowStatuses("service"))).toEqual(["completed"]);
                expect(yield* third).toEqual("acknowledged!");
                expect(yield* reviews).toEqual(["service"]);
            })
        ).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
    );
}, 30_000);

it("a worker handler can open a readable row reference but never a guessed or substituted one", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const host = yield* makeHost({
                    providers: [adapterProvider("pad", durableObjectProvider(namespace, release))],
                });
                const install = crypto.randomUUID();
                // The host narrows a more permissive worker. Only contributors can
                // read these notes. The policy needs a second table in the same snapshot.
                const restricted = {
                    ...contract,
                    policy: {
                        objects: {
                            select: [
                                sub("runs", {
                                    from: { source: { objectType: "Run" }, binding: "r" },
                                    where: exists({
                                        from: { source: { objectType: "Credit" }, binding: "c" },
                                        where: eq(field("c", "author"), currentUser()),
                                    }),
                                    select: ["id", "author", "text", "notes"].map((p) =>
                                        selectField(p, field("r", p))
                                    ),
                                }),
                            ],
                        },
                        actions: [{ actionType: "append", check: literal(true) }],
                        functions: [{ function: "preview", check: literal(true) }],
                    },
                };
                yield* host.deploy(install, build({ ...localPad, ontology: restricted }));
                const root = yield* host.bind(install, restricted);
                const pad = yield* root.get({ tenant: "blue", user: "alice" });
                for (const id of ["one", "two"])
                    yield* pad.backend.applyAction({ name: "append", id, parameters: { id, text: id } });
                const result = yield* queryData(pad.backend, {
                    select: [
                        sub("runs", {
                            from: { source: { objectType: "Run" }, binding: "r" },
                            select: [selectField("notes", field("r", "notes"))],
                        }),
                    ],
                });
                const [a, b] = (result.runs as { notes: OntologyReference }[]).map((row) => row.notes);
                expect(a!.source?.property).toBe("notes");
                const discussion = yield* pad.open(a!);
                yield* discussion.backend.applyAction({
                    name: "add",
                    id: "reply",
                    parameters: { id: "1", text: "keep this" },
                });
                const preview = (notes: OntologyReference) =>
                    pad.backend.executeFunction("preview", { notes });
                expect(yield* preview(a!)).toEqual(["keep this"]);
                expect(yield* preview(b!)).toEqual([]);
                const bob = yield* root.get({ tenant: "blue", user: "bob" });
                const peer = () => bob.backend.executeFunction("preview", { notes: a! });
                expect(yield* Effect.isFailure(peer())).toBe(true);
                yield* bob.backend.applyAction({
                    name: "append",
                    id: "three",
                    parameters: { id: "three", text: "edit" },
                });
                // Keep both the policy input and the source table changing.
                // Reading through the handler must make progress before edits stop.
                const edited = yield* Deferred.make<void>();
                let done = false;
                const writer = yield* Effect.forkScoped(
                    Effect.gen(function* () {
                        for (let i = 0; !done; i++) {
                            const id = "edit-" + i;
                            yield* pad.backend.applyAction({
                                name: "append",
                                id,
                                parameters: { id, text: id },
                            });
                            if (i === 0) yield* Deferred.succeed(edited, undefined);
                            yield* Effect.sleep("2 millis");
                        }
                    })
                );
                for (let i = 0; i < 3; i++) {
                    expect(
                        yield* Effect.all([preview(a!), peer(), preview(b!)], { concurrency: "unbounded" })
                    ).toEqual([["keep this"], ["keep this"], []]);
                    if (i === 0) yield* Deferred.await(edited);
                }
                done = true;
                yield* Fiber.join(writer);
                expect(yield* Effect.isFailure(preview({ ...b!, id: a!.id }))).toBe(true);
                expect(yield* Effect.isFailure(preview({ id: a!.id, ontology: a!.ontology }))).toBe(true);
            })
        ).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
    );
}, 15000);

it.each([
    "release",
    "contract",
    "import",
    "missing import",
    "dependency version",
    "reference version",
    "reference contract",
])("rejects a worker mismatch for %s", async (mismatch) => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const provider = durableObjectProvider(
                    namespace,
                    mismatch === "release" ? buildModule({ ...pad, version: "2.1.0" }) : release
                );
                const requested = mismatch === "contract" ? { ...contract, id: "unrelated" } : contract;
                const upstream = mismatch === "import" ? { ...document, id: "other" } : document;
                // The application knows only the reference's target ID. The
                // installed implementation also needs its schema and version.
                const discussion =
                    mismatch === "reference version"
                        ? { ...comments, version: "2.0.0" }
                        : mismatch === "reference contract"
                          ? { ...comments, ontology: s.ontology({ id: "notes" }) }
                          : comments;
                const host = yield* makeHost({ providers: [adapterProvider(requested.id!, provider)] });
                yield* host.deploy(
                    "mismatch",
                    build(
                        mismatch === "missing import"
                            ? provide(adapter(requested, requested.id!), {
                                  notes: comments,
                              })
                            : provide(
                                  adapter(
                                      implementOntology(requested, {
                                          imports: { upstream },
                                      }),
                                      requested.id!
                                  ),
                                  {
                                      notes: discussion,
                                      upstream: implementOntology(upstream, {
                                          version: mismatch === "dependency version" ? "2.0.0" : "1.1.0",
                                      }),
                                  }
                              )
                    )
                );
                const binding = yield* host.bind("mismatch", requested);
                expect(yield* Effect.result(binding.get({ tenant: "one", user: "bob" }))).toMatchObject({
                    _tag: "Failure",
                    failure: { kind: "SourceMismatch" },
                });
            })
        ).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
    );
});

it("one workspace endpoint can edit and preview a private Durable Object import", async () => {
    const workspace = s.ontology({
        id: "workspace",
        user: s.string(),
        context: { type: s.struct({ tenant: s.string() }) },
        actionTypes: { write: s.actionType({ parameters: { text: s.string() } }) },
        functions: { preview: s.functionSignature({ parameters: {}, returnType: s.list(s.string()) }) },
    });
    const application = adapter(
        implementOntology(workspace, {
            imports: { writer: contract, reader: contract },
        }),
        "workspace"
    );
    const graph = build(
        provide(application, () => ({
            writer: localPad,
            reader: provide(cachedProxy(contract), { upstream: localPad }),
        }))
    );
    const app: BackendAdapter = {
        version: "1",
        open: ({ partition }) =>
            Effect.succeed(
                makeOntologyBackend({
                    name: "workspace",
                    sourceId: partition.namespace,
                    ir: workspace,
                    networks: [],
                    supportsIdempotency: true,
                    execute: objectExecutor(() => Effect.succeed({ rows: [], complete: true })),
                    applyAction: ({ id, parameters }) =>
                        Effect.scoped(
                            Effect.gen(function* () {
                                const { env, open } = yield* providerEnvironment(application);
                                const pad = yield* open(env.writer);
                                return yield* pad.backend.applyAction({
                                    name: "append",
                                    id,
                                    parameters: { id, text: parameters.text },
                                });
                            })
                        ),
                    executeFunction: () =>
                        Effect.scoped(
                            Effect.gen(function* () {
                                const { env, open } = yield* providerEnvironment(application);
                                const pad = yield* open(env.reader);
                                return (yield* readObjects(pad.backend, rows)).rows.map(
                                    ({ value }) => String(value.author) + " wrote " + String(value.text)
                                );
                            })
                        ),
                })
            ),
    };
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const install = crypto.randomUUID();
                let allow = true;
                const host = yield* makeHost({
                    providers: [
                        adapterProvider("workspace", app),
                        adapterProvider("pad", durableObjectProvider(namespace, release)),
                    ],
                });
                yield* host.deploy(install, graph);
                const root = yield* host.bind(install, workspace);
                const server = yield* makeOntologyServer({
                    bind: () =>
                        allow
                            ? root.get({ tenant: "red", user: "alice" })
                            : Effect.fail(
                                  new BackendError({
                                      operation: "bind",
                                      kind: "Unauthenticated",
                                      retryable: false,
                                      message: "Expired session.",
                                  })
                              ),
                });
                const client = yield* makeOntologyLocalClient(server);
                const endpoint = yield* client.ontology();
                expect(endpoint.ir?.objectTypes).toEqual([]);
                expect(endpoint.ir?.actionTypes.map((a) => a.name)).toEqual(["write"]);
                const { backend } = endpoint;
                const preview = () => backend.executeFunction("preview", {});
                const write = {
                    name: "write",
                    id: "1",
                    parameters: { text: "a message" },
                };
                yield* backend.applyAction(write);
                yield* backend.applyAction(write);
                // Each invocation closes its own scope. Reuse the retained
                // reader after the request which activated it has finished.
                expect(yield* Effect.scoped(preview())).toEqual(["alice wrote a message"]);
                expect(yield* Effect.scoped(preview())).toEqual(["alice wrote a message"]);
                yield* host.deploy(install + "-blue", graph);
                const other = yield* (yield* host.bind(install + "-blue", workspace)).get({
                    tenant: "blue",
                    user: "alice",
                });
                expect(yield* other.backend.executeFunction("preview", {})).toEqual([]);
                allow = false;
                expect(yield* Effect.isFailure(preview())).toBe(true);
            })
        ).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
    );
}, 30000);

it("opens a referenced pad lazily and rebinds its one upstream on every call, including after eviction", async () => {
    const pad = provide(padModule, {
        upstream: adapter(implementOntology(document, { version: "1.1.0" }), "document"),
    });
    const graph = build(provide(implementOntology(library), { pad }));
    const names: string[] = [];
    const object = durableObjectProvider(
        {
            getByName: (name) => {
                names.push(name);
                return namespace.getByName(name);
            },
        },
        release
    );
    const documentsOpened: string[] = [];
    const documents: BackendAdapter = {
        version: "1",
        open: ({ reference, partition, principal }) =>
            Effect.sync(() => {
                const id = reference!.id;
                documentsOpened.push(id);
                return makeOntologyBackend({
                    name: "documents",
                    sourceId: partition.namespace,
                    ir: document,
                    networks: [],
                    supportsIdempotency: false,
                    executeFunction: () => Effect.die("no functions"),
                    applyAction: () => Effect.die("read only"),
                    execute: objectExecutor(() =>
                        Effect.succeed({
                            rows: [{ key: id, value: { id, text: id + "/" + String(principal.user) } }],
                            complete: true,
                        })
                    ),
                });
            }),
    };
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const install = crypto.randomUUID();
                const host = yield* makeHost({
                    providers: [adapterProvider("pad", object), adapterProvider("document", documents)],
                });
                yield* host.deploy(install, graph);
                const root = yield* host.bind(install, library);
                const alice = yield* root.get({ tenant: "one", user: "alice" });
                yield* alice.backend.applyAction({ name: "add", id: "a", parameters: { id: "a" } });
                const stored = (yield* readObjects(alice.backend, objectSubset("Page"))).rows[0]!.value
                    .pad as OntologyReference;
                expect(stored.source).toBeUndefined();
                expect(yield* Effect.isFailure(alice.open(stored))).toBe(true);
                const { pages } = yield* queryData(alice.backend, {
                    select: [
                        sub("pages", {
                            from: { source: { objectType: "Page" }, binding: "p" },
                            select: [selectField("pad", field("p", "pad"))],
                        }),
                    ],
                });
                const ref = (pages as { pad: OntologyReference }[])[0]!.pad;
                expect(names).toEqual([]);
                const pad = yield* alice.open(ref);
                expect(names).toHaveLength(1);
                expect(documentsOpened).toEqual([]);
                const preview = () => pad.backend.executeFunction("preview", {});
                expect(yield* preview()).toEqual([ref.id + "/alice"]);
                expect(new Set(documentsOpened)).toEqual(new Set([ref.id]));
                const stub = namespace.getByName(names[0]!);
                yield* Effect.promise(() => evictDurableObject(stub));
                const bob = yield* root.get({ tenant: "one", user: "bob" });
                const other = yield* bob.open(ref);
                expect(names[1]).toBe(names[0]);
                const peer = () => other.backend.executeFunction("preview", {});
                expect(yield* Effect.all([peer(), preview()], { concurrency: "unbounded" })).toEqual([
                    [ref.id + "/bob"],
                    [ref.id + "/alice"],
                ]);
                yield* alice.backend.applyAction({ id: "delete", name: "remove", parameters: { page: "a" } });
                expect(yield* Effect.isFailure(preview())).toBe(true);
            })
        ).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
    );
}, 30_000);
