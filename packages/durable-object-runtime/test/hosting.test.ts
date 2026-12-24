import { makeOntologyBackend } from "@party-stack/ontology-backend";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { makeHost, moduleBindings, type Provider } from "@party-stack/ontology-host";
import { makeOntologyServer } from "@party-stack/ontology-server";
import { makeOntologyLocalClient } from "@party-stack/ontology-server/rpc/local";
import {
    defineModule,
    provide,
    replicated,
    schema as s,
    shared,
    type OntologyReference,
} from "@party-stack/ontology-spec";
import { createOntology } from "@party-stack/ontology-spec/program";
import { field, selectField, sub } from "@party-stack/ontology-spec/query/ir";
import { build } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Runtimes } from "@party-stack/runtime";
import { evictDurableObject, runInDurableObject, runDurableObjectAlarm } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Effect } from "effect";
import { expect, it } from "vite-plus/test";
import { durableObjectProvider } from "../src/hosting.js";
import { contract, document, imports, release } from "./pad.js";
import type { HostedPad } from "./hosted.js";

const namespace = (env as unknown as { HOSTED_PAD: DurableObjectNamespace<HostedPad> }).HOSTED_PAD;
const routed = (version: string) =>
    build(defineModule({ ...contract, key: ["tenant"], provider: { name: "object", version } }));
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
        release.id
    );
    const installation = crypto.randomUUID();
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const host = yield* makeHost({
                    providers: { object: provider },
                    authorize: ({ principal }) => Effect.succeed(principal.user !== "guest"),
                });
                yield* host.deploy(installation, routed(provider.version));
                const pads = yield* host.bind(installation, contract);
                const open = (tenant: string, user: string, document = "a") =>
                    pads.get({ tenant, user }, { document });
                expect(yield* Effect.isFailure(open("one", "guest"))).toBe(true);
                expect(names).toHaveLength(0);
                const first = yield* open("one", "alice");
                const peer = yield* open("one", "bob");
                const other = yield* open("two", "alice");
                const separate = yield* open("one", "alice", "b");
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
                    [first.backend.applyAction(append("red")), other.backend.applyAction(append("blue"))],
                    { concurrency: "unbounded" }
                );
                expect((yield* peer.backend.query(rows)).rows).toEqual([
                    { key: "1", value: { id: "1", text: "red", author: "alice" } },
                ]);
                expect((yield* separate.backend.query(rows)).rows).toEqual([]);
                expect((yield* other.backend.query(rows)).rows[0]?.value.text).toBe("blue");
            })
        ).pipe(Effect.provide(Runtimes.layer(MemoryRuntime.layer)))
    );
    const stub = namespace.getByName(names[0]!);
    const alarm = await runInDurableObject(stub, (_, state) => state.storage.getAlarm());
    expect(alarm).toBeTypeOf("number");
    await evictDurableObject(stub);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await runInDurableObject(stub, (_, state) => state.storage.getAlarm())).toBeTypeOf("number");
    await evictDurableObject(stub);
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const host = yield* makeHost({
                    providers: { object: provider },
                    authorize: () => Effect.succeed(true),
                });
                yield* host.deploy(installation, routed(provider.version));
                const pads = yield* host.bind(installation, contract);
                const again = yield* pads.get({ tenant: "one", user: "bob" }, { document: "a" });
                expect((yield* again.backend.query(rows)).rows).toMatchObject([
                    { value: { text: "red", author: "alice" } },
                ]);
            })
        ).pipe(Effect.provide(Runtimes.layer(MemoryRuntime.layer)))
    );
}, 30_000);

it.each(["release", "contract"])("rejects a worker pinned to the wrong %s", async (mismatch) => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const provider = durableObjectProvider(
                    namespace,
                    mismatch === "release" ? "wrong" : release.id
                );
                const requested =
                    mismatch === "release"
                        ? contract
                        : { ...contract, ontology: { ...contract.ontology, id: "unrelated" } };
                const host = yield* makeHost({
                    providers: { object: provider },
                    authorize: () => Effect.succeed(true),
                });
                yield* host.deploy(
                    "mismatch",
                    build({
                        ...requested,
                        key: ["tenant"],
                        provider: { name: "object", version: provider.version },
                    })
                );
                const binding = yield* host.bind("mismatch", requested);
                expect(
                    yield* Effect.result(binding.get({ tenant: "one", user: "bob" }, { document: "a" }))
                ).toMatchObject({
                    _tag: "Failure",
                    failure: { kind: "SourceMismatch" },
                });
            })
        ).pipe(Effect.provide(Runtimes.layer(MemoryRuntime.layer)))
    );
});

it("one workspace endpoint can edit and preview a private Durable Object import", async () => {
    const selector = { document: s.string() };
    const workspace = s.ontology({
        id: "workspace",
        context: { type: s.struct({ tenant: s.string(), user: s.string() }) },
        actionTypes: { write: s.actionType({ parameters: { ...selector, text: s.string() } }) },
        functions: { preview: s.functionSignature({ parameters: selector, returnType: s.list(s.string()) }) },
    });
    const application = defineModule({
        ontology: workspace,
        key: ["tenant"],
        provider: { name: "app", version: "1" },
        imports: { writer: contract, reader: contract },
    });
    const pad = shared(
        "pads",
        defineModule({
            ...contract,
            provider: { name: "object", version: release.id },
        })
    );
    const graph = build(
        provide(application, {
            writer: pad,
            reader: provide(replicated(contract), { upstream: pad }),
        })
    );
    const app: Provider = {
        version: "1",
        open: ({ partition }) =>
            Effect.succeed(
                makeOntologyBackend({
                    name: "workspace",
                    sourceId: partition.namespace,
                    ir: workspace,
                    networks: [],
                    supportsIdempotency: true,
                    scan: () => Effect.succeed({ rows: [], complete: true }),
                    applyAction: ({ id, parameters }) =>
                        Effect.scoped(
                            Effect.gen(function* () {
                                const { writer } = yield* moduleBindings(application);
                                const pad = yield* writer.get({ document: String(parameters.document) });
                                return yield* pad.backend.applyAction({
                                    name: "append",
                                    id,
                                    parameters: { id, text: parameters.text },
                                });
                            })
                        ),
                    executeFunction: (_, parameters) =>
                        Effect.scoped(
                            Effect.gen(function* () {
                                const { reader } = yield* moduleBindings(application);
                                const pad = yield* reader.get({ document: String(parameters.document) });
                                return (yield* pad.backend.query(rows)).rows.map(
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
                    providers: { app, object: durableObjectProvider(namespace, release.id) },
                    authorize: ({ ontology }) => Effect.succeed(allow || ontology.id === "workspace"),
                });
                yield* host.deploy(install, graph);
                const root = yield* host.bind(install, workspace);
                const server = yield* makeOntologyServer({
                    bind: () => root.get({ tenant: "red", user: "alice" }),
                });
                const client = yield* makeOntologyLocalClient(server);
                const endpoint = yield* client.ontology();
                expect(endpoint.ir?.objectTypes).toEqual([]);
                expect(endpoint.ir?.actionTypes.map((a) => a.name)).toEqual(["write"]);
                const { backend } = endpoint;
                const preview = (document: string) => backend.executeFunction("preview", { document });
                const write = {
                    name: "write",
                    id: "1",
                    parameters: { document: "draft", text: "a message" },
                };
                yield* backend.applyAction(write);
                yield* backend.applyAction(write);
                expect(yield* preview("draft")).toEqual(["alice wrote a message"]);
                expect(yield* preview("other")).toEqual([]);
                allow = false;
                expect(yield* Effect.isFailure(preview("draft"))).toBe(true);
            })
        ).pipe(Effect.provide(Runtimes.layer(MemoryRuntime.layer)))
    );
}, 30000);

it("opens a referenced pad lazily and rebinds its one upstream on every call, including after eviction", async () => {
    const library = s.ontology({
        id: "library",
        context: { type: s.struct({ tenant: s.string(), user: s.string() }) },
        objectTypes: {
            Page: s.objectType({
                primaryKey: "id",
                properties: { id: s.string(), pad: s.ontologyReference(contract.ontology) },
            }),
        },
        actionTypes: ({ createObject }) => ({
            add: s.actionType({
                parameters: { id: s.string() },
                program: ({ id }) => [createObject("Page", { id, pad: createOntology(contract.ontology) })],
            }),
        }),
    });
    const padModule = provide(
        defineModule({
            ontology: contract.ontology,
            imports,
            provider: { name: "object", version: release.id },
        }),
        { upstream: defineModule({ ontology: document, provider: { name: "documents", version: "1" } }) }
    );
    const graph = build(defineModule({ ontology: library, key: ["tenant"], references: [padModule] }));
    const names: string[] = [];
    const object = durableObjectProvider(
        {
            getByName: (name) => {
                names.push(name);
                return namespace.getByName(name);
            },
        },
        release.id
    );
    const documentsOpened: string[] = [];
    const documents: Provider = {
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
                    scan: () =>
                        Effect.succeed({
                            rows: [{ key: id, value: { id, text: id + "/" + String(principal.user) } }],
                            complete: true,
                        }),
                });
            }),
    };
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const install = crypto.randomUUID();
                let allowed = true;
                const host = yield* makeHost({
                    providers: { object, documents },
                    authorize: (request) => Effect.succeed(allowed || request.ontology.id !== document.id),
                });
                yield* host.deploy(install, graph);
                const root = yield* host.bind(install, library);
                const alice = yield* root.get({ tenant: "one", user: "alice" });
                yield* alice.backend.applyAction({ name: "add", id: "a", parameters: { id: "a" } });
                const stored = (yield* alice.backend.query(objectSubset("Page"))).rows[0]!.value
                    .pad as OntologyReference;
                expect(stored.source).toBeUndefined();
                expect(yield* Effect.isFailure(alice.ontologies.open(stored))).toBe(true);
                const { pages } = yield* alice.backend.query({
                    select: [
                        sub("pages", {
                            from: { source: { objectType: "Page" }, binding: "p" },
                            select: [selectField("pad", field("p", "pad"))],
                        }),
                    ],
                });
                const ref = (pages as { pad: OntologyReference }[])[0]!.pad;
                expect(names).toEqual([]);
                const pad = yield* alice.ontologies.open(ref);
                expect(names).toHaveLength(1);
                expect(documentsOpened).toEqual([]);
                const preview = () => pad.backend.executeFunction("preview", {});
                expect(yield* preview()).toEqual([ref.id + "/alice"]);
                expect(new Set(documentsOpened)).toEqual(new Set([ref.id]));
                const stub = namespace.getByName(names[0]!);
                yield* Effect.promise(() => evictDurableObject(stub));
                const bob = yield* root.get({ tenant: "one", user: "bob" });
                const other = yield* bob.ontologies.open(ref);
                expect(names[1]).toBe(names[0]);
                const peer = () => other.backend.executeFunction("preview", {});
                expect(yield* Effect.all([peer(), preview()], { concurrency: "unbounded" })).toEqual([
                    [ref.id + "/bob"],
                    [ref.id + "/alice"],
                ]);
                allowed = false;
                expect(yield* Effect.isFailure(preview())).toBe(true);
            })
        ).pipe(Effect.provide(Runtimes.layer(MemoryRuntime.layer)))
    );
}, 30_000);
