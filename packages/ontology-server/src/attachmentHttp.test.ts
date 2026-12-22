import { makeOntologyBackend } from "@party-stack/ontology-backend";
import { BackendError, type OntologyBackendService } from "@party-stack/ontology-backend";
import { Type, AttachmentContentConstraint, type OntologyIR } from "@party-stack/ontology-spec";
import { byteChunks, collectByteBlob } from "@party-stack/ontology-storage/blobs";
import { Deferred, Effect, Fiber, Stream } from "effect";
import { FetchHttpClient } from "effect/http";
import { expect, test, vi } from "vite-plus/test";
import { makeOntologyHttpBackend, makeOntologyHttpHandler } from "./rpcHttp.js";

const ir: OntologyIR = {
    types: [],
    objectTypes: [],
    linkTypes: [],
    functions: [
        {
            name: "read",
            displayName: "Read",
            parameters: [
                {
                    name: "files",
                    displayName: "Files",
                    type: Type.list({
                        elementType: Type.attachment({
                            constraint: {
                                content: AttachmentContentConstraint.image({ mediaTypes: ["image/png"] }),
                            },
                        }),
                    }),
                },
            ],
            returnType: Type.string({}),
        },
    ],
    actionTypes: [
        {
            name: "save",
            displayName: "Save",
            logic: [],
            parameters: [
                {
                    name: "files",
                    displayName: "Files",
                    type: Type.list({ elementType: Type.attachment({}) }),
                },
            ],
        },
    ],
};
const setup = Effect.fnUntraced(function* (reject?: BackendError) {
    const first = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    const stage = vi.fn(() =>
        Effect.fail(
            new BackendError({
                operation: "stage",
                kind: "NotImplemented",
                message: "No proxy staging store.",
                retryable: false,
            })
        )
    );
    const committed = vi.fn();
    const executed = vi.fn();
    const calls: string[] = [];
    let definition = ir;
    let allowed = true;
    const authorize = vi.fn(() =>
        allowed
            ? Effect.void
            : Effect.fail(
                  new BackendError({
                      operation: "authorize",
                      kind: "Forbidden",
                      message: "Denied",
                      retryable: false,
                      actionOutcome: "not-committed",
                  })
              )
    );
    const backend: OntologyBackendService = makeOntologyBackend({
        ir,
        name: "provider",
        sourceId: "provider",
        supportsIdempotency: false,
        scan: () => Effect.succeed({ rows: [], complete: true }),
        executeFunction: (_name, parameters, uploads) =>
            Effect.gen(function* () {
                if (parameters.ignore) return yield* Effect.as(Effect.sleep(10), "ignored");
                const sizes = [];
                const targets = [];
                for (const { blob, target } of uploads ?? []) {
                    targets.push(target?.constraint?.content?.kind);
                    const source = {
                        type: "image/png",
                        stream: byteChunks(blob).pipe(Stream.tap(() => Deferred.succeed(first, undefined))),
                    };
                    const value = yield* collectByteBlob(source).pipe(Effect.orDie);
                    sizes.push(value.size);
                }
                executed(targets);
                return sizes.join(",");
            }),
        attachments: {
            stage,
            read: () => Effect.die("Unexpected read"),
            metadata: () => Effect.die("Unexpected metadata"),
        },
        applyAction: (request) =>
            Effect.gen(function* () {
                for (const upload of request.attachmentUploads ?? []) {
                    const source = {
                        ...("arrayBuffer" in upload.blob ? {} : upload.blob),
                        type: "application/octet-stream",
                        stream: byteChunks(upload.blob).pipe(
                            Stream.tap(() => Deferred.succeed(first, undefined))
                        ),
                    };
                    yield* collectByteBlob(source).pipe(
                        Effect.mapError((cause) =>
                            cause instanceof BackendError
                                ? cause
                                : new BackendError({
                                      operation: "applyAction",
                                      kind: "InvalidRequest",
                                      message: "Invalid upload.",
                                      retryable: false,
                                  })
                        )
                    );
                }
                if (reject) return yield* reject;
                committed();
                return {
                    operationId: request.id,
                    outcome: "committed" as const,
                    attachmentIdMappings: [{ localId: "audio", remoteId: "provider-audio" }],
                };
            }),
    });
    // Every HTTP request constructs a fresh server, as a stateless Worker may do.
    const fetch = (input: RequestInfo | URL, init?: RequestInit) =>
        Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const request = new Request(input, init);
                    calls.push(request.headers.get("content-type") ?? "");
                    const handler = yield* makeOntologyHttpHandler({
                        enableRealtime: true,
                        ir: definition,
                        backend,
                        authorize,
                    });
                    const response = yield* Effect.promise(() => handler(request));
                    const body = yield* Effect.promise(() => response.arrayBuffer());
                    return new Response(body, { status: response.status, headers: response.headers });
                })
            )
        );
    const client = yield* makeOntologyHttpBackend({ url: "https://ontology.test/rpc" }).pipe(
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(FetchHttpClient.Fetch, fetch)
    );
    return {
        client,
        first,
        finish,
        stage,
        committed,
        executed,
        calls,
        authorize,
        changeSchema: () => {
            definition = { ...ir, functions: [] };
        },
        deny: () => {
            allowed = false;
        },
    };
});

test("multipart action uploads stream directly through a stateless proxy without standalone staging", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const { client, first, finish, stage, committed, calls } = yield* setup();
                const stream = Stream.concat(
                    Stream.succeed(new Uint8Array(4096)),
                    Stream.fromEffect(Deferred.await(finish).pipe(Effect.as(new Uint8Array([3]))))
                );
                const action = yield* Effect.forkScoped(
                    client.applyAction({
                        id: "action",
                        name: "save",
                        parameters: { files: [{ id: "audio" }] },
                        attachmentUploads: [
                            { attachment: { id: "audio" }, blob: { stream, type: "audio/webm" } },
                        ],
                    })
                );
                yield* Deferred.await(first);
                expect(committed).not.toHaveBeenCalled();
                expect(stage).not.toHaveBeenCalled();
                yield* Deferred.succeed(finish, undefined);
                expect(yield* Fiber.join(action)).toMatchObject({
                    operationId: "action",
                    attachmentIdMappings: [{ localId: "audio", remoteId: "provider-audio" }],
                });
                expect(committed).toHaveBeenCalledOnce();
                expect(calls.filter((type) => type.startsWith("multipart/form-data"))).toHaveLength(1);
            })
        )
    );
});

test("multipart actions reauthorize before final EOF and reject truncated uploads without dispatch", async () => {
    for (const mode of ["revoked", "truncated"] as const) {
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const { client, first, finish, committed, deny } = yield* setup();
                    const stream = Stream.concat(
                        Stream.succeed(new Uint8Array(4096)),
                        Stream.fromEffect(Deferred.await(finish).pipe(Effect.as(new Uint8Array([3]))))
                    );
                    const action = yield* Effect.forkScoped(
                        Effect.result(
                            client.applyAction({
                                id: mode,
                                name: "save",
                                parameters: { files: [{ id: "audio" }] },
                                attachmentUploads: [
                                    {
                                        attachment: { id: "audio" },
                                        blob: {
                                            stream,
                                            type: "audio/webm",
                                            size: mode === "truncated" ? 5000 : undefined,
                                        },
                                    },
                                ],
                            })
                        )
                    );
                    yield* Deferred.await(first);
                    if (mode === "revoked") deny();
                    yield* Deferred.succeed(finish, undefined);
                    expect(yield* Fiber.join(action)).toMatchObject({
                        _tag: "Failure",
                        failure: { kind: mode === "revoked" ? "Forbidden" : "InvalidRequest" },
                    });
                    expect(committed).not.toHaveBeenCalled();
                })
            )
        );
    }
});

test("multipart unknown actions fail promptly without dispatch", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const { client, committed } = yield* setup();
                const result = yield* Effect.result(
                    client
                        .applyAction({
                            id: "unknown",
                            name: "unknown",
                            parameters: { files: [{ id: "audio" }] },
                            attachmentUploads: [{ attachment: { id: "audio" }, blob: new Blob(["audio"]) }],
                        })
                        .pipe(Effect.timeout(200))
                );
                expect(result).toMatchObject({
                    _tag: "Failure",
                    failure: { kind: "InvalidRequest", actionOutcome: "not-committed" },
                });
                expect(committed).not.toHaveBeenCalled();
            })
        )
    );
});

test("multipart failures preserve safe issues for visible action parameters", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const issue = {
                    path: ["files"],
                    code: "arraySize",
                    category: "input",
                    messageSource: "standard",
                    message: "Choose fewer files.",
                } as const;
                const { client, committed } = yield* setup(
                    new BackendError({
                        operation: "applyAction",
                        kind: "ValidationFailed",
                        retryable: false,
                        actionOutcome: "not-committed",
                        message: "Invalid files.",
                        issues: [issue],
                    })
                );
                const result = yield* Effect.result(
                    client.applyAction({
                        id: "invalid",
                        name: "save",
                        parameters: { files: [{ id: "audio" }] },
                        attachmentUploads: [{ attachment: { id: "audio" }, blob: new Blob(["audio"]) }],
                    })
                );
                expect(result).toMatchObject({
                    _tag: "Failure",
                    failure: { kind: "ValidationFailed", issues: [issue] },
                });
                expect(committed).not.toHaveBeenCalled();
            })
        )
    );
});

test("a stateless function receives multiple uploads in one multipart request without staging", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const { client, calls, stage, executed } = yield* setup();
                const files = [{ id: "a" }, { id: "b" }];
                const result = yield* client.executeFunction(
                    "read",
                    { files },
                    files.map((attachment, i) => ({
                        attachment,
                        blob: new Blob([new Uint8Array(i + 1)], { type: "image/png" }),
                    }))
                );
                expect(result).toBe("1,2");
                expect(executed).toHaveBeenCalledExactlyOnceWith(["image", "image"]);
                expect(stage).not.toHaveBeenCalled();
                expect(calls.filter((type) => type.startsWith("multipart/form-data"))).toHaveLength(1);
            })
        )
    );
});

test("multipart functions reject unrelated IDs and invalid media before dispatch", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const { client, executed } = yield* setup();
                for (const [id, type] of [
                    ["unknown", "image/png"],
                    ["a", "application/pdf"],
                ] as const) {
                    const result = yield* Effect.result(
                        client.executeFunction("read", { files: [{ id: "a" }] }, [
                            { attachment: { id }, blob: new Blob(["file"], { type }) },
                        ])
                    );
                    expect(result).toMatchObject({ _tag: "Failure", failure: { kind: "InvalidRequest" } });
                }
                expect(executed).not.toHaveBeenCalled();
            })
        )
    );
});

test("multipart functions reauthorize before releasing the last image", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const { client, first, finish, deny, executed } = yield* setup();
                const stream = Stream.concat(
                    Stream.succeed(new Uint8Array(4096)),
                    Stream.fromEffect(Deferred.await(finish).pipe(Effect.as(new Uint8Array([1]))))
                );
                const fiber = yield* Effect.forkScoped(
                    Effect.result(
                        client.executeFunction("read", { files: [{ id: "a" }] }, [
                            { attachment: { id: "a" }, blob: { stream, type: "image/png" } },
                        ])
                    )
                );
                yield* Deferred.await(first);
                deny();
                yield* Deferred.succeed(finish, undefined);
                expect(yield* Fiber.join(fiber)).toMatchObject({
                    _tag: "Failure",
                    failure: { kind: "Forbidden" },
                });
                expect(executed).not.toHaveBeenCalled();
            })
        )
    );
});

test("multipart calls use the same accepted definition as ordinary function calls", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const { client, changeSchema, executed } = yield* setup();
                const file = { id: "file" };
                changeSchema();
                const result = yield* Effect.result(
                    client.executeFunction("read", { files: [file] }, [
                        { attachment: file, blob: new Blob(["png"], { type: "image/png" }) },
                    ])
                );
                expect(result).toMatchObject({ _tag: "Failure", failure: { kind: "SchemaMismatch" } });
                expect(executed).not.toHaveBeenCalled();
            })
        )
    );
});

test("a provider cannot report success while skipping the final size check", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const { client } = yield* setup();
                const file = { id: "file" };
                const result = yield* Effect.result(
                    client.executeFunction("read", { files: [file], ignore: true }, [
                        {
                            attachment: file,
                            blob: { type: "image/png", size: 1000, stream: Stream.make(new Uint8Array(2)) },
                        },
                    ])
                );
                expect(result).toMatchObject({ _tag: "Failure", failure: { kind: "InvalidRequest" } });
            })
        )
    );
});
