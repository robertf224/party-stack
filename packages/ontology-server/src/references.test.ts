import * as BrowserWorker from "@effect/platform-browser/BrowserWorker";
import * as BrowserWorkerRunner from "@effect/platform-browser/BrowserWorkerRunner";
import { makeOntologyBackend } from "@party-stack/ontology-backend";
import { makeHost } from "@party-stack/ontology-host";
import { defineModule, schema as s, type OntologyReference } from "@party-stack/ontology-spec";
import { createOntology, deleteObject } from "@party-stack/ontology-spec/program";
import { field, selectField, sub } from "@party-stack/ontology-spec/query/ir";
import { collectByteBlob } from "@party-stack/ontology-storage/blobs";
import { build } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Runtimes } from "@party-stack/runtime";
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
    context: { type: s.struct({ tenant: s.string(), user: s.string() }) },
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
        remove: s.actionType({
            parameters: { entry: objectReference("Entry") },
            program: ({ entry }) => [deleteObject(entry)],
        }),
    }),
});
const storage = defineModule({ ontology: media, provider: { name: "store", version: "1" } });
const albums = defineModule({ ontology: album, references: [storage] });
const app = defineModule({ ontology: library, key: ["tenant"], references: [albums] });
const data = (objectType: string) => ({
    select: [
        sub("rows", {
            from: { source: { objectType }, binding: "r" },
            select: [selectField("target", field("r", "target"))],
        }),
    ],
});
const row = Effect.fnUntraced(function* (client: OntologyEndpoint, objectType: string) {
    const response = yield* client.backend.query(data(objectType));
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
                        authorize: () => Effect.succeed(true),
                        providers: {
                            store: {
                                version: "1",
                                open: ({ partition, reference, principal }) =>
                                    Effect.sync(() => {
                                        calls.push([reference?.id, principal.user, partition.namespace]);
                                        return makeOntologyBackend({
                                            name: "store",
                                            sourceId: partition.namespace,
                                            ir: media,
                                            supportsIdempotency: false,
                                            scan: () => Effect.succeed({ rows: [], complete: true }),
                                            applyAction: () => Effect.die("unexpected action"),
                                            executeFunction: (_name, _parameters, uploads) =>
                                                collectByteBlob(uploads![0]!.blob).pipe(
                                                    Effect.orDie,
                                                    Effect.map((b) => b.size)
                                                ),
                                        });
                                    }),
                            },
                        },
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
                    expect((yield* Effect.flip(root.ontologies.open(oversized))).kind).toBe("InvalidRequest");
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
                    const middle = yield* root.ontologies.open(first);
                    expect(middle.ir?.id).toBe("album");
                    yield* middle.backend.applyAction(add);
                    const second = yield* row(middle, "Item");
                    expect(yield* Effect.isFailure(root.ontologies.open(second))).toBe(true);
                    expect(yield* Effect.isFailure(middle.ontologies.open({ ...second, id: "bad" }))).toBe(
                        true
                    );
                    expect(calls).toEqual([]);
                    const last = yield* middle.ontologies.open(second);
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
                    expect(yield* Effect.isFailure(middle.backend.query(data("Item")))).toBe(true);
                    expect(yield* Effect.isFailure(last.definition.refresh)).toBe(true);
                    expect(calls).toHaveLength(count);
                })
            ).pipe(Effect.provide(Runtimes.layer(MemoryRuntime.layer)), Effect.timeout("15 seconds"))
        );
    },
    20000
);
