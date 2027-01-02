import * as BrowserWorker from "@effect/platform-browser/BrowserWorker";
import * as BrowserWorkerRunner from "@effect/platform-browser/BrowserWorkerRunner";
import { objectExecutor, queryData, readObjects, makeOntologyBackend } from "@party-stack/ontology-backend";
import { objectDocument } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { adapterProvider } from "@party-stack/ontology-host";
import { makeHost, makeReplicaHost } from "@party-stack/ontology-host";
import {
    adapter,
    implementOntology,
    provide,
    schema as s,
    type OntologyReference,
} from "@party-stack/ontology-spec";
import { createOntology, deleteObject } from "@party-stack/ontology-spec/program";
import { field, selectField, sub } from "@party-stack/ontology-spec/query/ir";
import { collectByteBlob } from "@party-stack/ontology-storage/blobs";
import { build } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect } from "effect";
import { FetchHttpClient } from "effect/http";
import { expect, test } from "vite-plus/test";
import { followPath } from "./referencePath.js";
import { makeOntologyServer } from "./routing.js";
import { makeOntologyHttpClient, makeOntologyHttpHandler } from "./rpcHttp.js";
import { makeOntologyLocalClient } from "./rpcLocal.js";
import { makeOntologyWorkerClient, serveOntologyWorker } from "./rpcWorker.js";
import type { OntologyEndpoint } from "./rpc.js";

const media = s.ontology({
    id: "media",
    functions: {
        size: s.functionSignature({ parameters: { file: s.attachment() }, returnType: s.integer() }),
    },
});
const album = s.ontology({
    id: "album",
    objectTypes: {
        Item: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), target: s.ontologyReference(media) },
        }),
    },
    actionTypes: ({ createObject }) => ({
        add: s.actionType({
            parameters: { id: s.string() },
            program: ({ id }) => [createObject("Item", { id, target: createOntology(media) })],
        }),
    }),
});
const library = s.ontology({
    id: "library",
    user: s.string(),
    context: { type: s.struct({ tenant: s.string() }) },
    objectTypes: {
        Entry: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), target: s.ontologyReference(album) },
        }),
    },
    actionTypes: ({ createObject, objectReference }) => ({
        add: s.actionType({
            parameters: { id: s.string() },
            program: ({ id }) => [createObject("Entry", { id, target: createOntology(album) })],
        }),
        alias: s.actionType({
            parameters: { id: s.string(), target: s.ontologyReference(album) },
            program: ({ id, target }) => [createObject("Entry", { id, target })],
        }),
        remove: s.actionType({
            parameters: { entry: objectReference("Entry") },
            program: ({ entry }) => [deleteObject(entry)],
        }),
    }),
});
const storage = adapter(media, "media");
const albums = provide(implementOntology(album), { media: storage });
const app = provide(implementOntology(library), { album: albums });
const data = (objectType: string) => ({
    select: [
        sub("rows", {
            from: { source: { objectType }, binding: "r" },
            select: [selectField("target", field("r", "target"))],
        }),
    ],
});
const row = Effect.fnUntraced(function* (client: OntologyEndpoint, objectType: string) {
    const response = yield* queryData(client.backend, data(objectType));
    return (response.rows as { target: OntologyReference }[])[0]!.target;
});

test.each(["http", "local", "worker"])(
    "%s selection follows nested references for metadata and file uploads and rechecks every hop",
    async (transport) => {
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const calls: unknown[] = [];
                    const host = yield* makeHost({
                        providers: [
                            adapterProvider("media", {
                                version: "1",
                                open: ({ partition, reference, principal }) =>
                                    Effect.sync(() => {
                                        calls.push([reference?.id, principal.user, partition.namespace]);
                                        return makeOntologyBackend({
                                            name: "store",
                                            sourceId: partition.namespace,
                                            ir: media,
                                            supportsIdempotency: false,
                                            execute: objectExecutor(() =>
                                                Effect.succeed({ rows: [], complete: true })
                                            ),
                                            applyAction: () => Effect.die("unexpected action"),
                                            executeFunction: (_name, _parameters, uploads) =>
                                                collectByteBlob(uploads![0]!.blob).pipe(
                                                    Effect.orDie,
                                                    Effect.map((b) => b.size)
                                                ),
                                        });
                                    }),
                            }),
                        ],
                    });
                    yield* host.deploy("files", build(app));
                    const binding = yield* host.bind("files", library);
                    let user = "alice";
                    const server = yield* makeOntologyServer({
                        routes: {
                            "files/:tenant": {
                                bind: ({ tenant }, request) =>
                                    binding.get({ tenant, user: request?.headers.get("x-user") ?? user }),
                            },
                        },
                    });
                    const handler = yield* makeOntologyHttpHandler(server);
                    const worker = Effect.gen(function* () {
                        const channel = new MessageChannel();
                        yield* Effect.addFinalizer(() =>
                            Effect.sync(() => {
                                channel.port1.close();
                                channel.port2.close();
                            })
                        );
                        yield* serveOntologyWorker(server).pipe(
                            Effect.provide(BrowserWorkerRunner.layerMessagePort(channel.port1))
                        );
                        return yield* makeOntologyWorkerClient().pipe(
                            Effect.provide(BrowserWorker.layer(() => channel.port2))
                        );
                    });
                    const client =
                        transport === "http"
                            ? yield* makeOntologyHttpClient({ url: "https://example.test/rpc" }).pipe(
                                  Effect.provide(FetchHttpClient.layer),
                                  Effect.provideService(FetchHttpClient.Fetch, (input, init) => {
                                      const request = new Request(input, init);
                                      request.headers.set("x-user", user);
                                      return handler(request);
                                  })
                              )
                            : transport === "worker"
                              ? yield* worker
                              : yield* makeOntologyLocalClient(server);
                    const root = yield* client.ontology("files/red");
                    const key = "café/? & 照片";
                    const add = { name: "add", id: "add", parameters: { id: key } };
                    yield* root.backend.applyAction(add);
                    const first = yield* row(root, "Entry");
                    // Wire limits and shape are enforced on both sides of the trust boundary.
                    const oversized = { ...first, id: "a".repeat(8192) };
                    expect((yield* Effect.flip(root.open(oversized))).kind).toBe("InvalidRequest");
                    if (transport === "http") {
                        const session = yield* binding.get({ tenant: "red", user });
                        const hop = { parent: "stale", reference: first };
                        for (const path of [
                            "%zz",
                            "[]",
                            JSON.stringify([{ ...hop, user: "admin" }]),
                            JSON.stringify(new Array(17).fill(hop)),
                            JSON.stringify([{ ...hop, reference: oversized }]),
                        ]) {
                            expect((yield* Effect.flip(followPath(session, path))).kind).toBe(
                                "InvalidRequest"
                            );
                        }
                        expect((yield* Effect.flip(followPath(session, JSON.stringify([hop])))).kind).toBe(
                            "SourceMismatch"
                        );
                    }
                    const middle = yield* root.open(first);
                    expect(middle.ir?.id).toBe("album");
                    const address = JSON.parse(JSON.stringify(middle.address));
                    expect(address.root).toBe("files/red");
                    expect((yield* client.ontology(address)).sourceId).toBe(middle.sourceId);
                    expect((yield* client.ontology(address, { resource: "meta" })).ir?.id).not.toBe("album");
                    yield* middle.backend.applyAction(add);
                    const second = yield* row(middle, "Item");
                    expect(yield* Effect.isFailure(root.open(second))).toBe(true);
                    expect(yield* Effect.isFailure(middle.open({ ...second, id: "bad" }))).toBe(true);
                    expect(calls).toEqual([]);
                    const last = yield* middle.open(second);
                    expect(last.ir?.id).toBe("media");
                    const file = { id: "1" };
                    const bytes = new Blob([new Uint8Array(150_000)], { type: "application/octet-stream" });
                    const size = last.backend.executeFunction("size", { file }, [
                        { attachment: file, blob: bytes },
                    ]);
                    expect(yield* size).toBe(bytes.size);
                    expect(calls.length).toBeGreaterThan(0);
                    expect(new Set(calls.map((v) => JSON.stringify(v))).size).toBe(1);
                    expect(calls[0]).toEqual([second.id, "alice", expect.any(String)]);
                    user = "bob";
                    expect(yield* Effect.isFailure(size)).toBe(true);
                    user = "alice";
                    yield* root.backend.applyAction({
                        name: "remove",
                        id: "remove",
                        parameters: { entry: key },
                    });
                    const count = calls.length;
                    expect(yield* Effect.isFailure(size)).toBe(true);
                    expect(yield* Effect.isFailure(queryData(middle.backend, data("Item")))).toBe(true);
                    expect(yield* Effect.isFailure(last.definition.refresh)).toBe(true);
                    expect(calls).toHaveLength(count);
                })
            ).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)), Effect.timeout("15 seconds"))
        );
    },
    20000
);

test("identical public contexts cannot cross hidden accounts, even on a shared source", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const host = yield* makeHost({
                    providers: [
                        adapterProvider("media", {
                            version: "1",
                            open: () => Effect.die("stale account must not activate the child"),
                        }),
                    ],
                });
                yield* host.deploy("empty", build(albums));
                const binding = yield* host.bind("empty", album);
                let user = "alice";
                const server = yield* makeOntologyServer({ bind: () => binding.get({ user }) });
                const rpc = yield* makeOntologyLocalClient(server);
                const alice = yield* rpc.ontology();
                expect(alice.context).toEqual({});
                expect(JSON.stringify(alice.description)).not.toContain("alice");
                yield* alice.backend.applyAction({ id: "save", name: "add", parameters: { id: "a" } });
                const first = yield* row(alice, "Item");
                user = "bob";
                const bob = yield* rpc.ontology();
                expect(bob.context).toEqual(alice.context);
                expect(bob.sourceId).toEqual(alice.sourceId);
                expect(bob.description.replicaIdentity!.key).not.toEqual(
                    alice.description.replicaIdentity!.key
                );
                expect((yield* Effect.flip(queryData(alice.backend, data("Item")))).kind).toBe(
                    "SourceMismatch"
                );
                expect(yield* Effect.isFailure(alice.open(first))).toBe(true);
                expect((yield* row(bob, "Item")).id).toEqual(first.id);
                user = "alice";
                expect((yield* row(alice, "Item")).id).toEqual(first.id);
            })
        ).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
    );
});

test("a device reopens offline and may change its authorized route without changing the download", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const account = { tenant: "red", user: "alice" };
                const host = yield* makeHost({
                    providers: [
                        adapterProvider("media", {
                            version: "1",
                            open: () => Effect.die("no media should open"),
                        }),
                    ],
                });
                yield* host.deploy("photos", build(app));
                const binding = yield* host.bind("photos", library);
                const server = yield* makeOntologyServer({ bind: () => binding.get(account) });
                const handler = yield* makeOntologyHttpHandler(server);
                let online = true;
                const connect = makeOntologyHttpClient({ url: "https://example.test/rpc" }).pipe(
                    Effect.provide(FetchHttpClient.layer),
                    Effect.provideService(FetchHttpClient.Fetch, (input, init) =>
                        online ? handler(new Request(input, init)) : Promise.reject(new TypeError("offline"))
                    )
                );
                const root = yield* (yield* connect).ontology();
                const add = (id: string) => ({ id, name: "add", parameters: { id } });
                yield* root.backend.applyAction(add("one"));
                const ref = yield* row(root, "Entry");
                const target = yield* root.open(ref);
                yield* target.backend.applyAction(add("first"));
                const saved = JSON.stringify(target.address);
                expect(
                    (yield* Effect.flip((yield* connect).ontology({ ...target.address, path: [] }))).kind
                ).toBe("InvalidRequest");
                const platform = yield* Platform;
                // Keep only the device's disk between starts. The workers, HTTP
                // clients, host, definition and replica are rebuilt from scratch.
                yield* platform.acquire({ owner: "replica-registry", namespace: "default" });
                yield* platform.acquire({
                    owner: "hosted:" + target.description.replicaIdentity!.key,
                    namespace: "photos",
                });
                const open = (user = "alice", address: typeof target.address = JSON.parse(saved)) =>
                    Effect.gen(function* () {
                        const client = yield* connect;
                        return yield* makeReplicaHost({
                            resolve: {
                                photos: {
                                    upstream: { client, ontology: address },
                                    context: { ...account, user },
                                    live: false,
                                },
                            },
                        });
                    });
                const items = objectSubset("Item");
                const ids = (rows: readonly { key: string | number }[]) => rows.map((r) => r.key).sort();
                yield* Effect.scoped(
                    Effect.gen(function* () {
                        const device = yield* open();
                        const local = yield* device.get("photos");
                        yield* local.replica.demand.pins.set({
                            name: "album",
                            query: objectDocument(items, ["id", "target"]),
                        });
                        expect((yield* device.syncOnce("photos")).pins).toMatchObject([
                            { name: "album", ready: true },
                        ]);
                        expect(ids(yield* local.replica.readSubset(items))).toEqual(["first"]);
                    })
                );
                online = false;
                // A plain open still checks the remote grant.
                expect(yield* Effect.isFailure(root.open(ref))).toBe(true);
                yield* Effect.scoped(
                    Effect.gen(function* () {
                        const device = yield* open();
                        const local = yield* device.get("photos");
                        expect(yield* local.replica.demand.pins.list).toMatchObject([{ name: "album" }]);
                        expect(ids(yield* local.replica.readSubset(items))).toEqual(["first"]);
                    })
                );
                const changed = {
                    path: target.address.path.map((hop) => ({
                        ...hop,
                        reference: {
                            ...hop.reference,
                            source: { ...hop.reference.source, primaryKey: "two" },
                        },
                    })),
                };
                const otherEditor = {
                    path: target.address.path.map((hop) => ({
                        ...hop,
                        reference: { ...hop.reference, id: "other" },
                    })),
                };
                for (const other of [open("bob"), open("alice", otherEditor)]) {
                    const rejected = yield* Effect.flip(
                        Effect.scoped(Effect.flatMap(other, (device) => device.get("photos")))
                    );
                    expect(rejected.kind).toBe("SourceMismatch");
                }
                // A different property is not a new identity, but an unverified
                // route cannot take over the retained replica while offline.
                expect(
                    yield* Effect.isFailure(
                        Effect.scoped(Effect.flatMap(open("alice", changed), (d) => d.get("photos")))
                    )
                ).toBe(true);
                online = true;
                yield* root.backend.applyAction({
                    name: "alias",
                    id: "link",
                    parameters: { id: "two", target: ref },
                });
                yield* target.backend.applyAction(add("second"));
                yield* Effect.scoped(
                    Effect.gen(function* () {
                        const address = JSON.parse(saved);
                        const device = yield* open("alice", address);
                        // A background job can start cold with no foreground reader.
                        expect((yield* device.syncOnce("photos", { revalidate: true })).pins).toMatchObject([
                            { name: "album", ready: true },
                        ]);
                        const local = yield* device.get("photos");
                        address.path[0].reference.id = "another";
                        yield* target.backend.applyAction(add("third"));
                        expect((yield* device.syncOnce("photos", { revalidate: true })).pins).toMatchObject([
                            { name: "album", ready: true },
                        ]);
                        expect(ids(yield* local.replica.readSubset(items))).toEqual([
                            "first",
                            "second",
                            "third",
                        ]);
                        yield* root.backend.applyAction({
                            name: "remove",
                            id: "gone",
                            parameters: { entry: "one" },
                        });
                        expect(yield* Effect.isFailure(readObjects(local.backend, items))).toBe(true);
                    })
                );
                // The original property is gone. Another readable one targets
                // the same instance, so the worker retains its pins and rows.
                const viaB = yield* root.open(yield* row(root, "Entry"));
                expect(viaB.sourceId).toBe(target.sourceId);
                expect(viaB.address).toEqual(changed);
                yield* viaB.backend.applyAction(add("fourth"));
                yield* Effect.scoped(
                    Effect.gen(function* () {
                        const device = yield* open("alice", viaB.address);
                        expect((yield* device.syncOnce("photos", { revalidate: true })).pins).toMatchObject([
                            { name: "album", ready: true },
                        ]);
                        const local = yield* device.get("photos");
                        expect(ids(yield* local.replica.readSubset(items))).toEqual([
                            "first",
                            "fourth",
                            "second",
                            "third",
                        ]);
                    })
                );
                online = false;
                yield* Effect.scoped(
                    Effect.gen(function* () {
                        const device = yield* open("alice", viaB.address);
                        const local = yield* device.get("photos");
                        expect(ids(yield* local.replica.readSubset(items))).toContain("fourth");
                    })
                );
            })
        ).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)), Effect.timeout("15 seconds"))
    );
}, 20000);
