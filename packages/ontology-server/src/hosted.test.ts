import { BackendError, makeOntologyBackend } from "@party-stack/ontology-backend";
import { makeHost } from "@party-stack/ontology-host";
import { defineModule, provide, replicated, schema as s } from "@party-stack/ontology-spec";
import { selectField, field, sub } from "@party-stack/ontology-spec/query/ir";
import { collectByteBlob } from "@party-stack/ontology-storage/blobs";
import { build } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Runtimes } from "@party-stack/runtime";
import { Effect } from "effect";
import { FetchHttpClient } from "effect/http";
import { expect, expectTypeOf, test } from "vite-plus/test";
import { makeOntologyServer } from "./routing.js";
import { makeOntologyHttpClient, makeOntologyHttpHandler } from "./rpcHttp.js";
import { makeOntologyLocalClient } from "./rpcLocal.js";

const fields = { id: s.string(), text: s.string() };
const document = s.ontology({
    id: "document",
    context: { type: s.struct({ tenant: s.string(), user: s.string() }) },
    objectTypes: { Run: s.objectType({ primaryKey: "id", properties: fields }) },
    actionTypes: ({ createObject }) => ({
        append: s.actionType({
            parameters: fields,
            program: ({ id, text }) => [createObject("Run", { id, text })],
        }),
    }),
});
const editing = { ontology: document, params: { document: s.string() } };
const child = defineModule({ ...editing, key: ["tenant"] });
const cache = provide({ ...replicated(editing), key: ["tenant"] }, { upstream: child });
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
                const host = yield* makeHost({
                    authorize: ({ principal, params }) =>
                        Effect.succeed(principal.user !== "guest" && params.document !== "private"),
                });
                yield* host.deploy("editor", build(cache));
                const editor = yield* host.bind("editor", editing);
                const server = yield* makeOntologyServer({
                    enableRealtime: true,
                    routes: {
                        "editing/:id": {
                            bind: ({ id }, request) => {
                                expectTypeOf(id).toEqualTypeOf<string>();
                                const user = request?.headers.get("x-test-user");
                                const tenant = request?.headers.get("x-test-tenant");
                                if (!tenant || !user)
                                    return Effect.fail(
                                        new BackendError({
                                            operation: "editor",
                                            kind: "Unauthenticated",
                                            message: "Missing principal",
                                            retryable: false,
                                        })
                                    );
                                return editor.get({ user, tenant }, { document: id });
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
                expect(yield* first.backend.query(runs)).toEqual({ runs: [{ text: "one" }] });
                expect(yield* second.backend.query(runs)).toEqual({ runs: [{ text: "two" }] });
                expect(yield* (yield* peer.ontology("editing/a%2Fb")).backend.query(runs)).toEqual({
                    runs: [{ text: "one" }],
                });
                expect(yield* (yield* other.ontology("editing/a%2Fb")).backend.query(runs)).toEqual({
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
        ).pipe(Effect.provide(Runtimes.layer(MemoryRuntime.layer)), Effect.timeout("12 seconds"))
    );
}, 15000);

test("a hosted endpoint rejects a raw backend even when it has the same fields as a view", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const host = yield* makeHost({ authorize: () => Effect.succeed(true) });
                yield* host.deploy("editor", build(child));
                const editor = yield* host.bind("editor", editing);
                const { backend, ir, context } = yield* editor.get(
                    { user: "a", tenant: "b" },
                    { document: "c" }
                );
                const server = yield* makeOntologyServer({
                    // @ts-expect-error Only a projected binding is safe to publish.
                    bind: () => Effect.succeed({ backend, ir, context }),
                });
                expect(yield* Effect.result(server.bind(""))).toMatchObject({
                    _tag: "Failure",
                    failure: { kind: "InvalidConfiguration" },
                });
            })
        ).pipe(Effect.provide(Runtimes.layer(MemoryRuntime.layer)))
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
                    authorize: () => Effect.succeed(true),
                    providers: {
                        files: {
                            version: "1",
                            open: ({ partition }) =>
                                Effect.succeed(
                                    makeOntologyBackend({
                                        name: "media",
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
                                    })
                                ),
                        },
                    },
                });
                yield* host.deploy(
                    "images",
                    build(
                        defineModule({
                            ontology: media,
                            key: ["tenant"],
                            provider: { name: "files", version: "1" },
                        })
                    )
                );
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
        ).pipe(Effect.provide(Runtimes.layer(MemoryRuntime.layer)), Effect.timeout(3500))
    );
});
