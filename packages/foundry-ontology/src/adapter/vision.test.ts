import { createLiveOntology } from "@party-stack/ontology";
import { makeOntologyServer } from "@party-stack/ontology-server";
import { defineOntology, o, type Infer } from "@party-stack/ontology-spec";
import { localClient } from "@party-stack/ontology/local";
import { Deferred, Effect, Fiber, Stream } from "effect";
import { expect, expectTypeOf, test, vi } from "vite-plus/test";
import { foundryVisionFunction, makeFoundryBackend } from "../index.js";
import type { ConnectionEgress } from "@party-stack/connect";
import type { AttachmentUpload } from "@party-stack/ontology-backend";
import type { attachment } from "@party-stack/ontology-spec/values";

const model = "com.example.models.reader";
const vision = foundryVisionFunction({ name: "visionCompletion", models: [model] });
const ir = defineOntology({
    types: [],
    actionTypes: [],
    objectTypes: [],
    linkTypes: [],
    functions: [
        vision.definition,
        {
            name: "lookup",
            displayName: "Lookup",
            parameters: [{ name: "photo", displayName: "Photo", type: o.attachment({}) }],
            returnType: o.string({}),
        },
    ],
});
const backend = (fetch: ConnectionEgress["fetch"]) =>
    makeFoundryBackend({
        ir,
        context: {},
        baseUrl: "https://foundry.example",
        ontologyId: "ontology",
        watch: false,
        egress: { fetch, createWebSocket: () => Effect.die("Unexpected socket") },
        visionFunctions: [vision],
    });

const proxy = (fetch: ConnectionEgress["fetch"]) =>
    localClient(
        Effect.flatMap(backend(fetch), (backend) =>
            makeOntologyServer({
                kind: "proxy",
                ir,
                backend,
                dangerouslyAllowInternalAccess: true,
                enableRealtime: true,
            })
        )
    );
const first = { id: "page1", type: "image/png" } as const;
const second = { id: "page2", type: "image/jpeg" } as const;
const input = { model, images: [first], prompt: "Read this." };
const file = { attachment: first, blob: new Blob(["png"], { type: first.type }) };

test("the binding infers the function name, model and image MIME types", () => {
    type Call = Infer<typeof ir>["functions"]["visionCompletion"];
    expectTypeOf<Call["parameters"]>().toEqualTypeOf<{
        images: attachment<"image/jpeg" | "image/png" | "image/webp">[];
        prompt: string;
        model: typeof model;
    }>();
});

test.each(["in process", "through a direct proxy"])(
    "a typed vision call accepts a File, Blob and reusable local handles %s",
    async (route) => {
        const fetch = vi.fn<ConnectionEgress["fetch"]>(() =>
            Effect.succeed(Response.json({ value: "done" }))
        );
        const live = await createLiveOntology<Infer<typeof ir>>(
            route === "in process" ? { ir, backend: backend(fetch) } : { client: proxy(fetch) }
        );
        try {
            const { attachment } = await live.attachments.create(file.blob, {
                target: { kind: "functionParameter", function: "visionCompletion", parameter: "images" },
            });
            const photo = new File(["jpeg"], "scan.jpg", { type: "image/jpeg" });
            const blob = new Blob(["webp"], { type: "image/webp" });
            expect(
                await live.functions.visionCompletion(
                    {
                        images: [photo, attachment, blob, attachment],
                        prompt: input.prompt,
                        model,
                    },
                    { signal: new AbortController().signal }
                )
            ).toBe("done");
            expect(fetch).toHaveBeenCalledOnce();
            const request = new Request(fetch.mock.calls[0]![0]);
            expect(request.url).toContain("/functions/queries/");
            const png = { type: "genericMedia", genericMedia: { mimeType: "IMAGE_PNG", content: "cG5n" } };
            expect(await request.json()).toEqual({
                parameters: {
                    messages: [
                        {
                            role: "USER",
                            content: [
                                {
                                    type: "genericMedia",
                                    genericMedia: { mimeType: "IMAGE_JPEG", content: "anBlZw==" },
                                },
                                png,
                                {
                                    type: "genericMedia",
                                    genericMedia: { mimeType: "IMAGE_WEBP", content: "d2VicA==" },
                                },
                                png,
                                { type: "text", text: input.prompt },
                            ],
                        },
                    ],
                },
            });
        } finally {
            await live.cleanup();
        }
    }
);

test("a single global query sends pages in input order and reads each multipart upload once", async () => {
    const fetch = vi.fn<ConnectionEgress["fetch"]>(() =>
        Effect.succeed(Response.json({ value: { completion: '{"answer":1}' } }))
    );
    const read: string[] = [];
    const upload = (image: typeof first | typeof second, bytes: number[]) => ({
        attachment: image,
        blob: {
            type: image.type,
            stream: Stream.suspend(() => {
                read.push(image.id);
                return Stream.make(new Uint8Array(bytes));
            }),
        },
    });
    const output = await Effect.runPromise(
        Effect.scoped(
            Effect.flatMap(backend(fetch), (source) =>
                source.executeFunction("visionCompletion", { ...input, images: [first, second, first] }, [
                    upload(second, [4, 5]),
                    upload(first, [1, 2, 3]),
                ])
            )
        )
    );
    expect(output).toBe('{"answer":1}');
    expect(read).toEqual(["page2", "page1"]);
    expect(fetch).toHaveBeenCalledOnce();
    const request = new Request(fetch.mock.calls[0]![0]);
    expect(request.method).toBe("POST");
    expect(request.url).toBe(
        `https://foundry.example/api/v2/functions/queries/${model}.CreateChatVisionCompletion/execute?preview=true`
    );
    const png = { type: "genericMedia", genericMedia: { mimeType: "IMAGE_PNG", content: "AQID" } };
    const jpeg = { type: "genericMedia", genericMedia: { mimeType: "IMAGE_JPEG", content: "BAU=" } };
    expect(await request.json()).toEqual({
        parameters: {
            messages: [{ role: "USER", content: [png, jpeg, png, { type: "text", text: input.prompt }] }],
        },
    });
});

test("a direct proxy passes Foundry's assigned attachment RID to ordinary ontology queries", async () => {
    const rid = "ri.attachments.main.attachment.remote";
    const fetch = vi
        .fn<ConnectionEgress["fetch"]>()
        .mockReturnValueOnce(Effect.succeed(Response.json({ rid })))
        .mockReturnValueOnce(Effect.succeed(Response.json({ value: "ok" })));
    const live = await createLiveOntology<Infer<typeof ir>>({ client: proxy(fetch) });
    try {
        expect(await live.functions.lookup({ photo: file.blob })).toBe("ok");
        expect(fetch).toHaveBeenCalledTimes(2);
        const upload = new Request(fetch.mock.calls[0]![0]);
        expect(new URL(upload.url).pathname).toBe("/api/v2/ontologies/attachments/upload");
        expect(await upload.text()).toBe("png");
        const query = new Request(fetch.mock.calls[1]![0]);
        expect(query.url).toBe("https://foundry.example/api/v2/ontologies/ontology/queries/lookup/execute");
        expect(await query.json()).toEqual({ parameters: { photo: rid } });
    } finally {
        await live.cleanup();
    }
});

test("the backend refuses unbound vision definitions and conflicting registrations", async () => {
    const options = {
        ir,
        baseUrl: "https://foundry.example",
        ontologyId: "ontology",
        context: {},
        watch: false,
        egress: {
            fetch: () => Effect.die("Unexpected fetch"),
            createWebSocket: () => Effect.die("Unexpected socket"),
        },
    };
    for (const visionFunctions of [
        [],
        [vision, vision],
        [foundryVisionFunction({ name: "visionCompletion", models: ["a.different.model"] })],
        [foundryVisionFunction({ name: "lookup", models: [model] })],
    ]) {
        const error = await Effect.runPromise(
            Effect.scoped(Effect.flip(makeFoundryBackend({ ...options, visionFunctions })))
        );
        expect(error.kind).toBe("InvalidConfiguration");
    }
});

test("disallowed models, remote handles and missing or unsupported uploads fail before any request", async () => {
    const fetch = vi.fn<ConnectionEgress["fetch"]>(() => Effect.die("Unexpected fetch"));
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const source = yield* backend(fetch);
                const cases: [Record<string, unknown>, AttachmentUpload[]][] = [
                    [{ ...input, model: "other" }, [file]],
                    [{ ...input, images: [] }, []],
                    [{ ...input, images: [{ id: "ri.attachments.main.attachment.remote" }] }, []],
                    [input, [{ ...file, attachment: second }]],
                    [input, [{ ...file, blob: new Blob(["pdf"], { type: "application/pdf" }) }]],
                    [input, [{ ...file, blob: new Blob([], { type: first.type }) }]],
                    [input, [{ ...file, blob: new Blob(["jpeg"], { type: second.type }) }]],
                    [{ ...input, images: [first, second] }, [file, file]],
                ];
                for (const [parameters, uploads] of cases) {
                    const error = yield* Effect.flip(
                        source.executeFunction("visionCompletion", parameters, uploads)
                    );
                    expect(error.kind).toBe("InvalidRequest");
                }
            })
        )
    );
    expect(fetch).not.toHaveBeenCalled();
});

test.each([
    [200, "InvalidResponse"],
    [413, "InvalidRequest"],
    [403, "Forbidden"],
] as const)("vision classifies a malformed or failed response (%i) without replay", async (status, kind) => {
    const fetch = vi.fn<ConnectionEgress["fetch"]>(() =>
        Effect.succeed(Response.json({ value: {} }, { status }))
    );
    const error = await Effect.runPromise(
        Effect.scoped(
            Effect.flatMap(backend(fetch), (source) =>
                Effect.flip(source.executeFunction("visionCompletion", input, [file]))
            )
        )
    );
    expect(error.kind).toBe(kind);
    expect(fetch).toHaveBeenCalledOnce();
});

test("interrupting vision execution cancels the selected account's request", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const started = yield* Deferred.make<AbortSignal>();
                const stopped = yield* Deferred.make<void>();
                const source = yield* backend((request) =>
                    Deferred.succeed(started, new Request(request).signal).pipe(
                        Effect.andThen(Effect.never),
                        Effect.ensuring(Deferred.succeed(stopped, undefined))
                    )
                );
                const run = yield* source
                    .executeFunction("visionCompletion", input, [file])
                    .pipe(Effect.forkScoped);
                const signal = yield* Deferred.await(started);
                expect(signal.aborted).toBe(false);
                yield* Fiber.interrupt(run);
                yield* Deferred.await(stopped);
                expect(signal.aborted).toBe(true);
            })
        )
    );
});
