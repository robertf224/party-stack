import {
    objectExecutor,
    queryData,
    readObjects,
    BackendError,
    makeOntologyBackend,
} from "@party-stack/ontology-backend";
import { pull } from "@party-stack/ontology-backend/meta";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { adapterProvider } from "@party-stack/ontology-host";
import { makeHost } from "@party-stack/ontology-host";
import { adapter, implementOntology, provide, cachedProxy, schema as s } from "@party-stack/ontology-spec";
import { selectField, field, sub, eq, user, literal } from "@party-stack/ontology-spec/query/ir";
import { collectByteBlob } from "@party-stack/ontology-storage/blobs";
import { build } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect } from "effect";
import { FetchHttpClient } from "effect/http";
import { expect, expectTypeOf, test } from "vite-plus/test";
import { makeOntologyServer } from "./routing.js";
import { makeOntologyHttpClient, makeOntologyHttpHandler } from "./rpcHttp.js";
import { makeOntologyLocalClient } from "./rpcLocal.js";

const fields = { id: s.string(), text: s.string() };
const document = s.ontology({
    id: "document",
    user: s.string(),
    context: { type: s.struct({ tenant: s.string(), document: s.string() }) },
    objectTypes: { Run: s.objectType({ primaryKey: "id", properties: fields }) },
    actionTypes: ({ createObject }) => ({
        append: s.actionType({
            parameters: fields,
            program: ({ id, text }) => [createObject("Run", { id, text })],
        }),
    }),
});
const child = implementOntology(document);
const cache = provide(cachedProxy(document), { upstream: child });
const runs = {
    select: [
        sub("runs", {
            from: { source: { objectType: "Run" }, binding: "r" },
            select: [selectField("text", field("r", "text"))],
        }),
    ],
};

test("a hosted editing route resolves each caller and document without granting replica administration", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const host = yield* makeHost();
                const rooms = new Map<
                    string,
                    import("@party-stack/ontology-host").OntologyBinding<typeof document>
                >();
                const release = build(cache);
                for (const tenant of ["red", "blue"])
                    for (const id of ["a/b", "b"]) {
                        const room = JSON.stringify([tenant, id]);
                        yield* host.deploy(room, release);
                        rooms.set(room, yield* host.bind(room, document));
                    }
                const server = yield* makeOntologyServer({
                    enableRealtime: true,
                    routes: {
                        "editing/:id": {
                            bind: ({ id }, request) => {
                                expectTypeOf(id).toEqualTypeOf<string>();
                                const user = request?.headers.get("x-test-user");
                                const tenant = request?.headers.get("x-test-tenant");
                                if (!tenant || !user || user === "guest")
                                    return Effect.fail(
                                        new BackendError({
                                            operation: "editor",
                                            kind: "Unauthenticated",
                                            message: "Missing principal",
                                            retryable: false,
                                        })
                                    );
                                const editor = rooms.get(JSON.stringify([tenant, id]));
                                if (!editor)
                                    return Effect.fail(
                                        new BackendError({
                                            operation: "editor",
                                            kind: "NotFound",
                                            message: "Unknown route.",
                                            retryable: false,
                                        })
                                    );
                                return editor.get({ user, tenant, document: id });
                            },
                        },
                    },
                });
                const handler = yield* makeOntologyHttpHandler(server);
                const connect = (tenant: string, user: string) =>
                    makeOntologyHttpClient({ url: "https://editor.test/rpc" }).pipe(
                        Effect.provide(FetchHttpClient.layer),
                        Effect.provideService(FetchHttpClient.Fetch, (input, init) => {
                            const request = new Request(input, init);
                            request.headers.set("x-test-user", user);
                            request.headers.set("x-test-tenant", tenant);
                            return handler(request);
                        })
                    );
                const me = yield* connect("red", "me");
                const peer = yield* connect("red", "peer");
                const other = yield* connect("blue", "me");
                const first = yield* me.ontology("editing/a%2Fb");
                const second = yield* me.ontology("editing/b");
                const append = (text: string) => ({
                    name: "append",
                    id: "same-id",
                    parameters: { id: "one", text },
                });
                yield* first.backend.applyAction(append("one"));
                yield* second.backend.applyAction(append("two"));
                expect(yield* queryData(first.backend, runs)).toEqual({ runs: [{ text: "one" }] });
                expect(yield* queryData(second.backend, runs)).toEqual({ runs: [{ text: "two" }] });
                expect(yield* queryData((yield* peer.ontology("editing/a%2Fb")).backend, runs)).toEqual({
                    runs: [{ text: "one" }],
                });
                expect(yield* queryData((yield* other.ontology("editing/a%2Fb")).backend, runs)).toEqual({
                    runs: [],
                });
                expect(yield* Effect.isFailure(me.ontology("editing/private"))).toBe(true);
                expect(yield* Effect.isFailure((yield* connect("red", "guest")).ontology("editing/b"))).toBe(
                    true
                );
                expect(yield* Effect.isFailure(me.ontology("editor"))).toBe(true);
                expect(first.systemBackend).toBeUndefined();
                expect("partitions" in server).toBe(false);
            })
        ).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)), Effect.timeout("12 seconds"))
    );
}, 15000);

test("hosted RPC exposes only the current caller's release manifest, contracts and selected predictions", async () => {
    const board = s.ontology({
        id: "board",
        user: s.string(),
        objectTypes: { Run: s.objectType({ primaryKey: "id", properties: fields }) },
        actionTypes: ({ createObject }) => ({
            append: s.actionType({
                id: "write-run",
                parameters: { id: s.string() },
                program: ({ id }) => [createObject("Run", { id, text: "private-authority-result" })],
                prediction: ({ id }) => [createObject("Run", { id, text: "pending" })],
            }),
            moderate: s.actionType({
                parameters: { id: s.string() },
                program: ({ id }) => [createObject("Run", { id, text: "private-moderation-result" })],
                prediction: ({ id }) => [createObject("Run", { id, text: "moderator-prediction" })],
            }),
        }),
        functions: { status: s.functionSignature({ parameters: {}, returnType: s.string() }) },
        policy: {
            objects: {
                select: [
                    sub("rows", {
                        from: { source: { objectType: "Run" }, binding: "r" },
                        select: ["id", "text"].map((name) => selectField(name, field("r", name))),
                    }),
                ],
            },
            actions: [
                { actionType: "append", check: literal(true) },
                { actionType: "moderate", check: eq(user(), literal("admin")) },
            ],
            functions: [{ function: "status", check: literal(true) }],
        },
    });
    const graph = (version: string) =>
        build(
            implementOntology(board, {
                version,
                functions: {
                    status: {
                        javascript: `export const status = () => 'private-function-source-${version}'`,
                    },
                },
            })
        );
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const host = yield* makeHost({
                    installation: {
                        authenticate: (credential: string) =>
                            Effect.succeed(credential === "installer-ticket" ? "installer" : undefined),
                        authorize: (actor) => Effect.succeed(actor === "installer"),
                    },
                    loadJavaScript: () => Effect.succeed({ status: () => "ready" }),
                });
                const release = yield* host.publish(graph("1.0.0"));
                const { generation } = yield* host.deploy("board", release, {
                    credential: "installer-ticket",
                });
                const binding = yield* host.bind("board", board);
                const server = yield* makeOntologyServer({
                    bind: (request) =>
                        binding.get({
                            user:
                                request?.headers.get("authorization") === "Bearer moderator-ticket"
                                    ? "admin"
                                    : "reader",
                        }),
                });
                const handler = yield* makeOntologyHttpHandler(server);
                const open = Effect.fnUntraced(function* (ticket: string) {
                    const transport = yield* makeOntologyHttpClient({ url: "https://board.test/rpc" }).pipe(
                        Effect.provide(FetchHttpClient.layer),
                        Effect.provideService(FetchHttpClient.Fetch, (input, init) => {
                            const request = new Request(input, init);
                            request.headers.set("authorization", "Bearer " + ticket);
                            return handler(request);
                        })
                    );
                    const client = yield* transport.ontology();
                    const meta = yield* client.metaBackend!;
                    const { rows } = yield* readObjects(meta, objectSubset("Prediction"));
                    return { client, meta, rows };
                });
                const admin = yield* open("moderator-ticket");
                const reader = yield* open("reader-ticket");
                const [append, moderate] = board.actionTypes;
                const selected = yield* pull(admin.meta, { actionTypeNames: ["append"] });
                expect(selected.actionTypes).toEqual([
                    expect.objectContaining({
                        id: "write-run",
                        name: "append",
                        prediction: append!.prediction,
                    }),
                ]);
                expect(selected.actionTypes[0]).not.toHaveProperty("program");
                expect(admin.rows).toHaveLength(2);
                expect(reader.rows).toHaveLength(1);
                const artifact = reader.rows[0]!.key;
                expect(reader.rows[0]!.value).toEqual({ id: artifact, program: append!.prediction });
                const hidden = admin.rows.find(({ key }) => key !== artifact)!;
                expect(hidden.value).toEqual({ id: hidden.key, program: moderate!.prediction });
                const descriptor = (yield* readObjects(reader.meta, objectSubset("Ontology"))).rows[0]!.value;
                expect(descriptor.release).toEqual({
                    id: release,
                    generation,
                    predictions: [{ actionTypeId: "write-run", artifact }],
                });
                const actions = (yield* readObjects(reader.meta, objectSubset("ActionType"))).rows;
                expect(actions.map(({ key }) => key)).toEqual(["append"]);
                expect(actions[0]!.value).not.toHaveProperty("program");
                expect(actions[0]!.value).not.toHaveProperty("prediction");
                expect(reader.client.ir?.actionTypes).toEqual(selected.actionTypes);
                expect(
                    yield* Effect.flip(pull(reader.meta, { actionTypeNames: ["moderate"] }))
                ).toMatchObject({
                    kind: "InvalidResponse",
                    message: "Missing requested metadata action types: moderate.",
                });
                // Knowing another caller's artifact address gives no further access.
                const address = objectSubset("Prediction", {
                    where: eq(field("row", "id"), literal(hidden.key)),
                });
                expect((yield* readObjects(admin.meta, address)).rows).toEqual([hidden]);
                expect((yield* readObjects(reader.meta, address)).rows).toEqual([]);
                const visible = JSON.stringify([
                    reader.client.description,
                    reader.client.ir,
                    descriptor,
                    actions,
                    reader.rows,
                ]);
                expect(visible).not.toMatch(
                    /private-|moderate|moderator-prediction|installer-ticket|reader-ticket/
                );
                expect(visible).not.toContain(hidden.key);

                // Replacing private code advances the deployment without changing the
                // contract or invalidating the same prediction's content address.
                const next = yield* host.publish(graph("1.0.1"));
                expect(next).not.toBe(release);
                yield* host.deploy("board", next, { credential: "installer-ticket", expected: generation });
                const reopened = yield* open("reader-ticket");
                const updated = (yield* readObjects(reopened.meta, objectSubset("Ontology"))).rows[0]!.value;
                expect(updated.release).toEqual({
                    id: next,
                    generation: generation + 1,
                    predictions: [{ actionTypeId: "write-run", artifact }],
                });
                expect(reopened.rows).toEqual(reader.rows);
            })
        ).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
    );
});

test("a hosted endpoint rejects a raw backend even when it has the same fields as a view", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const host = yield* makeHost();
                yield* host.deploy("editor", build(child));
                const editor = yield* host.bind("editor", document);
                const { backend, ir, context } = yield* editor.get({ user: "a", tenant: "b", document: "c" });
                const server = yield* makeOntologyServer({
                    // @ts-expect-error Only a projected binding is safe to publish.
                    bind: () => Effect.succeed({ backend, ir, context }),
                });
                expect(yield* Effect.result(server.bind(""))).toMatchObject({
                    _tag: "Failure",
                    failure: { kind: "InvalidConfiguration" },
                });
            })
        ).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
    );
});

test("a chunked function upload remains bound to the same view across independent RPC calls", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const media = s.ontology({
                    id: "media",
                    context: { type: s.struct({ tenant: s.string() }) },
                    functions: {
                        size: s.functionSignature({
                            parameters: { file: s.attachment() },
                            returnType: s.integer(),
                        }),
                    },
                });
                let binds = 0;
                const host = yield* makeHost({
                    providers: [
                        adapterProvider("media", {
                            version: "1",
                            open: ({ partition }) =>
                                Effect.succeed(
                                    makeOntologyBackend({
                                        name: "media",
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
                                    })
                                ),
                        }),
                    ],
                });
                yield* host.deploy("images", build(adapter(media, "media")));
                const files = yield* host.bind("images", media);
                const server = yield* makeOntologyServer({
                    bind: () => {
                        binds++;
                        return files.get({ tenant: "demo" });
                    },
                });
                const { backend } = yield* (yield* makeOntologyLocalClient(server)).ontology();
                const file = { id: "1" };
                const blob = new Blob([new Uint8Array(150_000)], { type: "application/octet-stream" });
                expect(yield* backend.executeFunction("size", { file }, [{ attachment: file, blob }])).toBe(
                    blob.size
                );
                expect(binds).toBeGreaterThan(3);
            })
        ).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)), Effect.timeout(3500))
    );
});
