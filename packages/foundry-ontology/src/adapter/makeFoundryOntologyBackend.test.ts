import { Type, Expression } from "@party-stack/ontology";
import { objectDocument } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { makeOntologyHttpBackend, makeOntologyHttpHandler } from "@party-stack/ontology-server/rpc/http";
import { collectByteBlob } from "@party-stack/ontology-storage/blobs";
import { Effect, Stream, Fiber, Scope, Exit } from "effect";
import { FetchHttpClient } from "effect/http";
import { Temporal } from "temporal-polyfill";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { encodeFoundryMediaId } from "./foundryMediaId.js";
import { makeFoundryOntologyBackend, isFoundryNotFoundError } from "./makeFoundryOntologyBackend.js";
import type { OntologyClient } from "@party-stack/foundry-client";

const mediaMocks = vi.hoisted(() => ({
    metadata: vi.fn(),
    uploadMedia: vi.fn(),
}));
const attachmentMocks = vi.hoisted(() => ({
    get: vi.fn(),
    upload: vi.fn(),
    uploadWithRid: vi.fn(),
}));
const ontologyMocks = vi.hoisted(() => ({
    executeQuery: vi.fn(),
    applyWithOverrides: vi.fn(),
    getActionType: vi.fn(),
    getMediaContent: vi.fn(),
    getMediaMetadata: vi.fn(),
}));
const metadataMocks = vi.hoisted(() => ({
    bulkLoadOntologyEntities: vi.fn(),
}));

vi.mock("./uploads.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("./uploads.js")>()),
    uploadFoundryMedia: mediaMocks.uploadMedia,
}));
vi.mock("@osdk/foundry.mediasets", () => ({
    MediaSets: mediaMocks,
}));
vi.mock("@osdk/client.unstable", () => ({
    bulkLoadOntologyEntities: metadataMocks.bulkLoadOntologyEntities,
}));
vi.mock("@osdk/foundry.ontologies", async (importOriginal) => {
    const original = await importOriginal<typeof import("@osdk/foundry.ontologies")>();
    return {
        ...original,
        Actions: {
            ...original.Actions,
            applyWithOverrides: ontologyMocks.applyWithOverrides,
        },
        Queries: {
            ...original.Queries,
            execute: ontologyMocks.executeQuery,
        },
        Attachments: {
            ...original.Attachments,
            get: attachmentMocks.get,
            upload: attachmentMocks.upload,
            uploadWithRid: attachmentMocks.uploadWithRid,
        },
        ActionTypesV2: {
            ...original.ActionTypesV2,
            get: ontologyMocks.getActionType,
        },
        MediaReferenceProperties: {
            ...original.MediaReferenceProperties,
            getMediaContent: ontologyMocks.getMediaContent,
            getMediaMetadata: ontologyMocks.getMediaMetadata,
        },
    };
});

beforeEach(() => {
    vi.clearAllMocks();
});

describe("isFoundryNotFoundError", () => {
    it("recognizes Foundry HTTP and API not-found errors", () => {
        expect(
            isFoundryNotFoundError({
                statusCode: 404,
            })
        ).toBe(true);
        expect(
            isFoundryNotFoundError({
                errorCode: "NOT_FOUND",
            })
        ).toBe(true);
        expect(
            isFoundryNotFoundError({
                statusCode: 500,
            })
        ).toBe(false);
    });
});

it("delivers action 404 reference details through native apply and validation", async () => {
    const adapter = makeFoundryOntologyBackend({
        client: { ontologyRid: "ontology" } as OntologyClient,
        watch: false,
        ir: {
            types: [],
            objectTypes: [],
            linkTypes: [],
            functions: [],
            actionTypes: [
                {
                    name: "create",
                    displayName: "Create",
                    logic: [],
                    parameters: [
                        {
                            name: "project",
                            displayName: "Project",
                            type: Type.objectReference({ objectType: "Project" }),
                        },
                    ],
                },
            ],
        },
    });
    ontologyMocks.applyWithOverrides.mockRejectedValue(
        Object.assign(new Error("Failed to fetch: 404"), {
            statusCode: 404,
            errorName: "ActionParameterObjectNotFound",
            parameters: { parameterId: "project" },
        })
    );
    const error = {
        kind: "ValidationFailed",
        actionOutcome: "not-committed",
        issues: [{ path: ["project"], code: "InvalidObjectReference" }],
    };
    await expect(applyNative(adapter, "create", { project: "deleted" }, {})).rejects.toMatchObject(error);
    await expect(
        Effect.runPromise(
            validateNative(adapter, "create", { project: "deleted" }, { objects: {}, context: {} })
        )
    ).rejects.toMatchObject(error);
    expect(ontologyMocks.applyWithOverrides).toHaveBeenCalledTimes(2);
});

describe("Foundry action execution time overrides", () => {
    const adapter = makeFoundryOntologyBackend({
        client: {
            ontologyRid: "ri.ontology.main.1",
        } as OntologyClient,
        ir: {
            types: [],
            objectTypes: [],
            linkTypes: [],
            actionTypes: [
                {
                    name: "setTimestamp",
                    displayName: "Set timestamp",
                    parameters: [
                        {
                            name: "__now",
                            displayName: "Current time",
                            type: Type.timestamp({}),
                            defaultValue: Expression.now({}),
                        },
                    ],
                    logic: [],
                },
            ],
            functions: [],
        },
    });
    const isoInstant = "2026-09-17T20:21:00Z";
    const temporalLike = {
        toString: () => isoInstant,
    };

    it.each([
        ["Temporal.Instant", Temporal.Instant.from(isoInstant)],
        ["Date", new Date(isoInstant)],
        ["Temporal-like value from another module", temporalLike],
    ])("serializes a %s as a raw ISO instant", async (_description, value) => {
        expect(temporalLike).not.toBeInstanceOf(Temporal.Instant);
        ontologyMocks.applyWithOverrides.mockResolvedValue({
            operationId: "operation-1",
            validation: { result: "VALID" },
            edits: {
                type: "edits",
                edits: [],
            },
        });

        await applyNative(adapter, "setTimestamp", { __now: value }, { objects: {} });

        expect(ontologyMocks.applyWithOverrides.mock.calls[0]?.[3]).toMatchObject({
            overrides: {
                actionExecutionTime: isoInstant,
            },
        });
    });

    it("rejects an invalid execution time before making a Foundry request", async () => {
        await expect(
            applyNative(adapter, "setTimestamp", { __now: "not an ISO instant" }, { objects: {} })
        ).rejects.toMatchObject({ kind: "InvalidRequest", actionOutcome: "not-committed" });
        expect(ontologyMocks.applyWithOverrides).not.toHaveBeenCalled();
    });
});

describe("Foundry action API names", () => {
    it.each([
        ["createWarrantySubmissionForBBStreamline", "create-warranty-submission-for-b-b-streamline"],
        [
            "com.palantirfoundry.valinorEnterprises.streamline.completeTask",
            "com.palantirfoundry.valinor-enterprises.streamline.complete-task",
        ],
    ])("applies %s using the exact reversible API name", async (name, apiName) => {
        ontologyMocks.applyWithOverrides.mockResolvedValue({
            operationId: "operation-1",
            validation: { result: "VALID" },
            edits: {
                type: "edits",
                edits: [],
            },
        });
        const adapter = makeFoundryOntologyBackend({
            client: {
                ontologyRid: "ri.ontology.main.1",
            } as OntologyClient,
            ir: {
                types: [],
                objectTypes: [],
                linkTypes: [],
                actionTypes: [
                    {
                        name,
                        displayName: "Action",
                        parameters: [],
                        logic: [],
                    },
                ],
                functions: [],
            },
            watch: false,
        });

        await applyNative(adapter, name, {}, { objects: {} });

        expect(ontologyMocks.applyWithOverrides.mock.calls[0]?.[2]).toBe(apiName);
    });
});

describe("Foundry action idempotency", () => {
    const adapter = makeFoundryOntologyBackend({
        client: { ontologyRid: "ri.ontology.main.1" } as OntologyClient,
        ir: {
            types: [],
            objectTypes: [],
            linkTypes: [],
            actionTypes: [{ name: "completeTask", displayName: "Complete task", parameters: [], logic: [] }],
            functions: [],
        },
        watch: false,
    });
    const id = "0b6f2f4e-9c1d-4f5a-8e2b-3d7c6a1f0e9d";
    const conflict = (errorName: string) =>
        Object.assign(new Error(errorName), {
            statusCode: 409,
            errorCode: "CONFLICT",
            errorName,
            errorInstanceId: "instance",
            parameters: { idempotencyKey: id, actionRid: "ri.actions.main.action.1" },
        });

    it("sends the request ID as Foundry's idempotency key", async () => {
        ontologyMocks.applyWithOverrides.mockResolvedValue({
            operationId: "operation-1",
            validation: { result: "VALID" },
            edits: { type: "edits", edits: [] },
        });
        await applyNative(adapter, "completeTask", {}, { idempotencyKey: id });
        expect(ontologyMocks.applyWithOverrides.mock.calls[0]?.[4]).toEqual({
            preview: true,
            idempotencyKey: id,
        });
    });

    it("commits a request an earlier attempt already applied, reading every type back", async () => {
        ontologyMocks.applyWithOverrides.mockRejectedValue(conflict("ApplyActionAlreadyCompleted"));
        const { receipt } = await applyNative(adapter, "completeTask", {}, { idempotencyKey: id });
        expect(receipt).toEqual({
            operationId: id,
            outcome: "committed",
            providerOperationId: "ri.actions.main.action.1",
        });
    });

    it("retries a request an earlier attempt is still applying", async () => {
        ontologyMocks.applyWithOverrides.mockRejectedValue(conflict("ApplyActionAlreadyStarted"));
        await expect(applyNative(adapter, "completeTask", {}, { idempotencyKey: id })).rejects.toMatchObject({
            kind: "Unavailable",
            retryable: true,
            actionOutcome: "unknown",
        });
    });

    it("declares keyed idempotency", async () => {
        const backend = await Effect.runPromise(Effect.scoped(adapter));
        expect(backend.supportsIdempotency).toBe(true);
    });
});

describe("Foundry live behavior", () => {
    const ir = {
        types: [],
        objectTypes: [
            {
                name: "Task",
                displayName: "Task",
                pluralDisplayName: "Tasks",
                primaryKey: "id",
                properties: [
                    {
                        name: "id",
                        displayName: "ID",
                        type: Type.string({}),
                    },
                ],
            },
        ],
        linkTypes: [],
        actionTypes: [
            {
                name: "updateTask",
                displayName: "Update task",
                parameters: [],
                logic: [],
            },
        ],
        functions: [],
    };

    beforeEach(() => {
        ontologyMocks.applyWithOverrides.mockResolvedValue({
            operationId: "operation-1",
            validation: { result: "VALID" },
            edits: {
                type: "edits",
                edits: [
                    {
                        type: "modifyObject",
                        objectType: "Task",
                        primaryKey: "task-1",
                    },
                ],
            },
        });
    });

    it("keeps the existing physical watcher across native actions without history or collection loads", async () => {
        const socket = new EventTarget() as EventTarget & {
            readyState: number;
            send: ReturnType<typeof vi.fn>;
            close: ReturnType<typeof vi.fn>;
        };
        socket.readyState = 1;
        socket.send = vi.fn();
        socket.close = vi.fn(() => {
            socket.readyState = 3;
            socket.dispatchEvent(new Event("close"));
        });
        const createWebSocket = vi.fn(async () => socket as unknown as WebSocket);
        const fetch = vi.fn<typeof globalThis.fetch>(() => {
            throw new Error("Unexpected history or collection read");
        });
        const adapter = makeFoundryOntologyBackend({
            client: {
                baseUrl: "https://foundry.example",
                ontologyRid: "ontology",
                fetch,
                createWebSocket,
            } as unknown as OntologyClient,
            ir,
        });
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const backend = yield* adapter;
                    yield* Effect.forkScoped(
                        backend.watch!(objectDocument(objectSubset("Task")))!.pipe(
                            Effect.flatMap(Stream.runDrain)
                        ),
                        {
                            startImmediately: true,
                        }
                    );
                    yield* Effect.promise(() =>
                        vi.waitFor(() => expect(createWebSocket).toHaveBeenCalledTimes(1))
                    );
                    for (const id of ["first", "second"]) {
                        expect(
                            (yield* backend.applyAction({ id, name: "updateTask", parameters: {} }))
                                .providerOperationId
                        ).toBe("operation-1");
                    }
                    expect(createWebSocket).toHaveBeenCalledTimes(1);
                    expect(socket.close).not.toHaveBeenCalled();
                    expect(fetch).not.toHaveBeenCalled();
                    expect(ontologyMocks.applyWithOverrides).toHaveBeenCalledTimes(2);
                })
            )
        );
        expect(socket.close).toHaveBeenCalledOnce();
    });

    it.each(["edits", "largeScaleEdits"])(
        "returns native edit receipts without waiting on UI collections (%s)",
        async (type) => {
            if (type === "largeScaleEdits")
                ontologyMocks.applyWithOverrides.mockResolvedValue({
                    operationId: "operation-1",
                    validation: { result: "VALID" },
                    edits: { type: "largeScaleEdits", editedObjectTypes: ["Task"] },
                });
            const awaitOperationId = vi.fn(() => Promise.resolve());
            const adapter = makeFoundryOntologyBackend({
                client: {
                    ontologyRid: "ri.ontology.main.1",
                } as OntologyClient,
                ir,
            });

            const result = await applyNative(
                adapter,
                "updateTask",
                {},
                {
                    idempotencyKey: "local-invocation",
                    objects: {
                        Task: {
                            utils: { awaitOperationId },
                        } as never,
                    },
                }
            );

            expect(awaitOperationId).not.toHaveBeenCalled();
            expect(result?.receipt).toMatchObject({
                operationId: "local-invocation",
                outcome: "committed",
                providerOperationId: "operation-1",
            });
        }
    );

    it("returns after backend acceptance when live is false", async () => {
        const awaitOperationId = vi.fn(() => Promise.resolve());
        const adapter = makeFoundryOntologyBackend({
            client: {
                ontologyRid: "ri.ontology.main.1",
            } as OntologyClient,
            ir,
            watch: false,
        });

        await applyNative(
            adapter,
            "updateTask",
            {},
            {
                objects: {
                    Task: {
                        utils: { awaitOperationId },
                    } as never,
                },
            }
        );

        expect(awaitOperationId).not.toHaveBeenCalled();
    });
});

describe("Foundry attachments", () => {
    const attachmentType = Type.attachment({
        meta: { foundry: { kind: "attachment" } },
    });
    const adapter = makeFoundryOntologyBackend({
        client: {
            ontologyRid: "ri.ontology.main.1",
        } as OntologyClient,
        ir: {
            types: [],
            objectTypes: [],
            linkTypes: [],
            actionTypes: [],
            functions: [],
        },
    });
    const materializeAttachment = (
        value: import("@party-stack/ontology/values").attachment,
        bytes: Blob,
        settings: { target?: import("@party-stack/ontology-spec").AttachmentTypeDef }
    ) =>
        Effect.runPromise(
            Effect.scoped(
                Effect.flatMap(adapter, (backend) => backend.attachments!.stage!(value, bytes, settings))
            )
        );
    const target = attachmentType.value;
    const blob = new Blob(["attachment"], { type: "text/plain" });

    const actionOptions = {
        client: { ontologyRid: "ontology" } as OntologyClient,
        watch: false,
        ir: {
            types: [],
            objectTypes: [],
            linkTypes: [],
            functions: [],
            actionTypes: [
                {
                    name: "save",
                    displayName: "Save",
                    logic: [],
                    parameters: [
                        {
                            name: "files",
                            displayName: "Files",
                            type: Type.list({ elementType: attachmentType }),
                        },
                    ],
                },
            ],
        },
    };
    const actionAdapter = makeFoundryOntologyBackend(actionOptions);

    it("rejects a short native upload even when Foundry already has the RID", async () => {
        const attachment = { id: "ri.attachments.main.attachment.existing" };
        attachmentMocks.get.mockResolvedValue({ rid: attachment.id });
        ontologyMocks.applyWithOverrides.mockResolvedValue({ edits: { type: "edits", edits: [] } });
        const blob = { type: "text/plain", size: 3, stream: Stream.make(new Uint8Array([1, 2])) };
        await expect(
            applyNative(
                actionAdapter,
                "save",
                { files: [attachment] },
                {
                    attachmentUploads: [{ attachment, blob, target }],
                }
            )
        ).rejects.toMatchObject({ kind: "InvalidRequest", actionOutcome: "not-committed" });
        expect(ontologyMocks.applyWithOverrides).not.toHaveBeenCalled();
    });

    it("validates multipart bytes for an existing RID before applying an action", async () => {
        const attachment = { id: "ri.attachments.main.attachment.existing" };
        attachmentMocks.get.mockResolvedValue({ rid: attachment.id });
        ontologyMocks.applyWithOverrides.mockResolvedValue({ edits: { type: "edits", edits: [] } });
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const handler = yield* makeOntologyHttpHandler({
                        enableRealtime: true,
                        ir: actionOptions.ir,
                        backend: yield* actionAdapter,
                        authorize: () => Effect.void,
                    });
                    const client = yield* makeOntologyHttpBackend({ url: "https://ontology.test/rpc" }).pipe(
                        Effect.provide(FetchHttpClient.layer),
                        Effect.provideService(FetchHttpClient.Fetch, (input, init) =>
                            handler(new Request(input, init))
                        )
                    );
                    const save = (id: string, size: number) =>
                        client.applyAction({
                            id,
                            name: "save",
                            parameters: { files: [attachment] },
                            attachmentUploads: [
                                {
                                    attachment,
                                    blob: {
                                        type: "text/plain",
                                        size,
                                        stream: Stream.make(new Uint8Array([1, 2])),
                                    },
                                },
                            ],
                        });
                    const rejected = yield* Effect.flip(save("truncated", 3));
                    expect(rejected).toMatchObject({
                        kind: "InvalidRequest",
                        actionOutcome: "not-committed",
                    });
                    expect(ontologyMocks.applyWithOverrides).not.toHaveBeenCalled();
                    expect(yield* save("complete", 2)).toMatchObject({ outcome: "committed" });
                    expect(ontologyMocks.applyWithOverrides).toHaveBeenCalledOnce();
                    expect(
                        ontologyMocks.applyWithOverrides.mock.calls[0]?.[3].request.parameters.files
                    ).toEqual([attachment.id]);
                    expect(attachmentMocks.upload).not.toHaveBeenCalled();
                    expect(attachmentMocks.uploadWithRid).not.toHaveBeenCalled();
                })
            )
        );
    });

    it("uploads ordinary attachments inside native action execution and returns mappings only in its receipt", async () => {
        attachmentMocks.upload.mockResolvedValue({ rid: "ri.attachments.main.attachment.canonical" });
        ontologyMocks.applyWithOverrides.mockResolvedValue({
            operationId: "provider-1",
            edits: { type: "edits", edits: [] },
        });
        const parameters = { files: [{ id: "local" }, { id: "local" }] };
        const result = await applyNative(actionAdapter, "save", parameters, {
            idempotencyKey: "operation-1",
            attachmentUploads: [{ attachment: { id: "local" }, blob, target }],
        });
        expect(result.receipt).toMatchObject({
            operationId: "operation-1",
            providerOperationId: "provider-1",
            attachmentIdMappings: [
                { localId: "local", remoteId: "ri.attachments.main.attachment.canonical" },
            ],
        });
        expect(attachmentMocks.upload).toHaveBeenCalledOnce();
        expect(ontologyMocks.applyWithOverrides.mock.calls[0]?.[3].request.parameters.files).toEqual([
            "ri.attachments.main.attachment.canonical",
            "ri.attachments.main.attachment.canonical",
        ]);
        expect(parameters.files[0]?.id).toBe("local");

        ontologyMocks.applyWithOverrides.mockClear();
        attachmentMocks.upload.mockRejectedValue(new Error("Upload disconnected"));
        await expect(
            applyNative(actionAdapter, "save", parameters, {
                attachmentUploads: [{ attachment: { id: "local" }, blob, target }],
            })
        ).rejects.toMatchObject({ actionOutcome: "not-committed" });
        expect(ontologyMocks.applyWithOverrides).not.toHaveBeenCalled();
    });

    it("uploads a function call's staged attachments and passes their ids", async () => {
        const functionAdapter = makeFoundryOntologyBackend({
            client: { ontologyRid: "ontology" } as OntologyClient,
            watch: false,
            ir: {
                types: [],
                objectTypes: [],
                linkTypes: [],
                actionTypes: [],
                functions: [
                    {
                        name: "readPages",
                        displayName: "Read pages",
                        parameters: [
                            {
                                name: "pages",
                                displayName: "Pages",
                                type: Type.list({ elementType: attachmentType }),
                            },
                            { name: "prompt", displayName: "Prompt", type: Type.string({}) },
                        ],
                        returnType: Type.string({}),
                    },
                ],
            },
        });
        attachmentMocks.upload.mockResolvedValue({ rid: "ri.attachments.main.attachment.page" });
        ontologyMocks.executeQuery.mockResolvedValue({ value: "read" });
        const run = (
            uploads?: readonly { attachment: { id: string }; blob: Blob; target: typeof target }[]
        ) =>
            Effect.runPromise(
                Effect.scoped(
                    Effect.flatMap(functionAdapter, (backend) =>
                        backend.executeFunction(
                            "readPages",
                            { pages: [{ id: "local" }], prompt: "Fill it." },
                            uploads
                        )
                    )
                )
            );
        expect(await run([{ attachment: { id: "local" }, blob, target }])).toBe("read");
        expect(attachmentMocks.upload).toHaveBeenCalledOnce();
        expect(ontologyMocks.executeQuery.mock.calls[0]?.[3]).toEqual({
            parameters: { pages: ["ri.attachments.main.attachment.page"], prompt: "Fill it." },
        });

        // A call without staged attachments uploads nothing.
        attachmentMocks.upload.mockClear();
        ontologyMocks.executeQuery.mockClear();
        await run();
        expect(attachmentMocks.upload).not.toHaveBeenCalled();
        expect(ontologyMocks.executeQuery.mock.calls[0]?.[3].parameters.pages).toEqual(["local"]);
    });

    it("lets Foundry assign a canonical RID for an opaque local ID", async () => {
        attachmentMocks.upload.mockResolvedValue({
            rid: "ri.attachments.main.attachment.remote",
        });

        await expect(
            materializeAttachment(
                {
                    id: "local-id",
                    type: "text/plain",
                },
                blob,
                { target }
            )
        ).resolves.toEqual({
            id: "ri.attachments.main.attachment.remote",
            type: "text/plain",
        });
        expect(attachmentMocks.upload).toHaveBeenCalledWith(expect.anything(), blob, {
            filename: "",
        });
        expect(attachmentMocks.get).not.toHaveBeenCalled();
        expect(attachmentMocks.uploadWithRid).not.toHaveBeenCalled();
    });

    it("preserves an existing Foundry attachment RID", async () => {
        attachmentMocks.get.mockResolvedValue({
            rid: "ri.attachments.main.attachment.existing",
        });

        await expect(
            materializeAttachment(
                {
                    id: "ri.attachments.main.attachment.existing",
                },
                blob,
                { target }
            )
        ).resolves.toMatchObject({ id: "ri.attachments.main.attachment.existing" });
        expect(attachmentMocks.upload).not.toHaveBeenCalled();
        expect(attachmentMocks.uploadWithRid).not.toHaveBeenCalled();
    });

    it("uploads a missing preassigned Foundry attachment RID", async () => {
        attachmentMocks.get.mockRejectedValue({
            statusCode: 404,
        });

        await expect(
            materializeAttachment(
                {
                    id: "ri.attachments.main.attachment.missing",
                },
                blob,
                { target }
            )
        ).resolves.toMatchObject({ id: "ri.attachments.main.attachment.missing" });
        expect(attachmentMocks.uploadWithRid).toHaveBeenCalledWith(
            expect.anything(),
            "ri.attachments.main.attachment.missing",
            blob,
            {
                filename: "",
                preview: true,
            }
        );
    });

    it("does not treat other lookup failures as a missing attachment", async () => {
        const error = new Error("Foundry unavailable");
        attachmentMocks.get.mockRejectedValue(error);

        await expect(
            materializeAttachment(
                {
                    id: "ri.attachments.main.attachment.existing",
                },
                blob,
                { target }
            )
        ).rejects.toMatchObject({ kind: "Unavailable", retryable: true });
        expect(attachmentMocks.upload).not.toHaveBeenCalled();
        expect(attachmentMocks.uploadWithRid).not.toHaveBeenCalled();
    });
});

describe("Foundry media attachments", () => {
    const mediaId = {
        mediaSetRid: "ri.mio.main.media-set.1",
        mediaSetViewRid: "ri.mio.main.view.2",
        mediaItemRid: "ri.mio.main.media-item.3",
    };
    const mediaReference = {
        mimeType: "image/png",
        reference: {
            type: "mediaSetViewItem" as const,
            mediaSetViewItem: mediaId,
        },
    };
    const mediaType = Type.attachment({
        meta: { foundry: { kind: "media" } },
    });
    const mediaBackendOptions = {
        client: {
            baseUrl: "https://foundry.example/",
            ontologyRid: "ri.ontology.main.1",
        } as OntologyClient,
        ir: {
            types: [],
            objectTypes: [],
            linkTypes: [],
            actionTypes: [
                {
                    name: "createMedia",
                    displayName: "Create Media",
                    parameters: [
                        {
                            name: "media",
                            displayName: "Media",
                            type: mediaType,
                        },
                        {
                            name: "caption",
                            displayName: "Caption",
                            type: Type.optional({ type: Type.string({}) }),
                        },
                    ],
                    logic: [],
                },
            ],
            functions: [],
        },
    };
    const adapter = makeFoundryOntologyBackend(mediaBackendOptions);
    const getAttachmentMetadata = (
        value: import("@party-stack/ontology/values").attachment,
        selection: readonly ("size" | "type" | "name" | "dimensions")[]
    ) =>
        Effect.runPromise(
            Effect.scoped(
                Effect.flatMap(adapter, (backend) =>
                    backend.attachments!.metadata(value, { select: selection })
                )
            )
        );
    const target = mediaType.value;

    it("requires media to upload during action execution", async () => {
        await expect(
            Effect.runPromise(
                Effect.scoped(
                    Effect.flatMap(adapter, (backend) =>
                        backend.attachments!.stage!({ id: "local-id" }, new Blob(["media"]), { target })
                    )
                )
            )
        ).rejects.toMatchObject({ kind: "NotImplemented" });
    });

    it("uploads media during action execution and returns a tokenless mapping", async () => {
        const temporaryReference = {
            ...mediaReference,
            reference: {
                ...mediaReference.reference,
                mediaSetViewItem: {
                    ...mediaId,
                    token: "temporary-token",
                },
            },
        };
        mediaMocks.uploadMedia.mockResolvedValue(temporaryReference);
        ontologyMocks.applyWithOverrides.mockResolvedValue({
            operationId: "operation-1",
            validation: { result: "VALID" },
            edits: {
                type: "edits",
                edits: [],
            },
        });
        const blob = new Blob(["image"], {
            type: "image/png",
        });
        const attachment = {
            id: "local-id",
            name: "image.png",
            type: "image/png",
        };

        await expect(
            applyNative(
                adapter,
                "createMedia",
                { media: attachment, caption: null },
                {
                    objects: {},
                    attachmentUploads: [
                        {
                            attachment,
                            target,
                            blob,
                        },
                    ],
                }
            )
        ).resolves.toMatchObject({
            attachmentIdMappings: [
                {
                    localId: "local-id",
                    remoteId: encodeFoundryMediaId(mediaId),
                },
            ],
        });
        expect(ontologyMocks.applyWithOverrides.mock.calls[0]?.[3]).toMatchObject({
            request: {
                parameters: {
                    media: temporaryReference,
                    caption: null,
                },
            },
        });
    });

    it("validates without executing or uploading media", async () => {
        ontologyMocks.applyWithOverrides.mockResolvedValue({
            validation: {
                result: "INVALID",
                submissionCriteria: [
                    {
                        result: "INVALID",
                        configuredFailureMessage: "Only administrators may submit.",
                    },
                ],
                parameters: {},
            },
        });

        await expect(
            Effect.runPromise(
                validateNative(
                    adapter,
                    "createMedia",
                    {
                        media: {
                            id: encodeFoundryMediaId(mediaId),
                            type: "image/png",
                        },
                    },
                    {
                        objects: {},
                    }
                )
            )
        ).resolves.toEqual({
            certain: true,
            value: {
                kind: "err",
                value: [
                    {
                        message: "Only administrators may submit.",
                        code: "custom",
                        category: "custom",
                        source: "submission",
                        messageSource: "configured",
                    },
                ],
            },
        });
        const request = ontologyMocks.applyWithOverrides.mock.calls[0]?.[3] as unknown as {
            request: {
                options: {
                    mode: string;
                };
            };
        };
        expect(request.request.options).toEqual({
            mode: "VALIDATE_ONLY",
        });
        expect(mediaMocks.uploadMedia).not.toHaveBeenCalled();
    });

    it("proves impossible submission criteria without validating incomplete parameters", async () => {
        ontologyMocks.getActionType.mockResolvedValue({
            rid: "ri.action-type.main.action-type.1",
        });
        metadataMocks.bulkLoadOntologyEntities.mockResolvedValue({
            actionTypes: [
                {
                    actionType: {
                        actionTypeLogic: {
                            validation: {
                                actionTypeLevelValidation: {
                                    rules: {
                                        adminOnly: {
                                            condition: {
                                                type: "comparison",
                                                comparison: {
                                                    left: {
                                                        type: "staticValue",
                                                        staticValue: {
                                                            type: "string",
                                                            string: "user",
                                                        },
                                                    },
                                                    operator: "EQUALS",
                                                    right: {
                                                        type: "staticValue",
                                                        staticValue: {
                                                            type: "string",
                                                            string: "admin",
                                                        },
                                                    },
                                                },
                                            },
                                            displayMetadata: {
                                                failureMessage: "Only administrators may submit.",
                                            },
                                        },
                                    },
                                },
                            },
                        },
                    },
                },
            ],
        });

        await expect(
            Effect.runPromise(
                validateDraftNative(
                    makeFoundryOntologyBackend({
                        ...mediaBackendOptions,
                        context: {
                            userId: "user-1",
                        },
                    }),
                    "createMedia",
                    {},
                    {
                        objects: {},
                        context: {
                            userId: "user-1",
                        },
                        knownParameters: [],
                    }
                )
            )
        ).resolves.toEqual({
            certain: true,
            value: {
                kind: "err",
                value: [
                    {
                        message: "Impossible submission criterion: Only administrators may submit.",
                    },
                ],
            },
        });
        expect(ontologyMocks.applyWithOverrides).not.toHaveBeenCalled();
    });

    it("reports uncertain draft validation without a context userId", async () => {
        await expect(
            Effect.runPromise(
                validateDraftNative(
                    adapter,
                    "createMedia",
                    {},
                    {
                        objects: {},
                        knownParameters: [],
                    }
                )
            )
        ).resolves.toEqual({
            certain: false,
        });
        expect(ontologyMocks.getActionType).not.toHaveBeenCalled();
        expect(metadataMocks.bulkLoadOntologyEntities).not.toHaveBeenCalled();
    });

    it("reports a known required parameter as missing", async () => {
        await expect(
            Effect.runPromise(
                validateDraftNative(
                    makeFoundryOntologyBackend({
                        ...mediaBackendOptions,
                        context: {
                            userId: "user-1",
                        },
                    }),
                    "createMedia",
                    {},
                    {
                        objects: {},
                        context: {
                            userId: "user-1",
                        },
                        knownParameters: ["media"],
                    }
                )
            )
        ).resolves.toEqual({
            certain: true,
            value: {
                kind: "err",
                value: [
                    {
                        message: "A value is required.",
                        code: "required",
                        category: "input",
                        source: "parameter",
                        messageSource: "standard",
                        path: ["media"],
                    },
                ],
            },
        });
        expect(metadataMocks.bulkLoadOntologyEntities).not.toHaveBeenCalled();
        expect(ontologyMocks.applyWithOverrides).not.toHaveBeenCalled();
    });

    it("classifies missing media sources and response bodies without retrying malformed responses", async () => {
        const attachment = { id: encodeFoundryMediaId(mediaId), type: "image/png" };
        const read = (
            value: typeof attachment & {
                source?: { objectType: string; primaryKey: string; property: string };
            }
        ) =>
            Effect.runPromise(
                Effect.scoped(
                    Effect.result(Effect.flatMap(adapter, (backend) => backend.attachments!.read(value)))
                )
            );
        expect(await read(attachment)).toMatchObject({
            _tag: "Failure",
            failure: { kind: "InvalidRequest", retryable: false },
        });
        expect(ontologyMocks.getMediaContent).not.toHaveBeenCalled();
        ontologyMocks.getMediaContent.mockResolvedValue(new Response(null));
        expect(
            await read({
                ...attachment,
                source: { objectType: "Task", primaryKey: "one", property: "media" },
            })
        ).toMatchObject({
            _tag: "Failure",
            failure: { kind: "InvalidResponse", retryable: false },
        });
    });

    it("reads confirmed media through its object property source", async () => {
        const id = encodeFoundryMediaId(mediaId);
        const attachment = {
            id,
            type: "image/png",
            source: {
                objectType: "Task",
                primaryKey: "task-1",
                property: "media",
            },
        };
        ontologyMocks.getMediaContent.mockResolvedValue(new Response(new Blob(["image"])));
        ontologyMocks.getMediaMetadata.mockResolvedValue({
            sizeBytes: 5,
            mediaType: "image/png",
            path: undefined,
        });

        await expect(
            Effect.runPromise(
                Effect.scoped(
                    Effect.flatMap(adapter, (backend) => backend.attachments!.read(attachment)).pipe(
                        Effect.flatMap(collectByteBlob)
                    )
                )
            ).then((blob) => blob.text())
        ).resolves.toBe("image");
        await expect(getAttachmentMetadata(attachment, ["size", "type", "name"])).resolves.toEqual({
            size: 5,
            type: "image/png",
            name: undefined,
        });
        expect(ontologyMocks.getMediaContent).toHaveBeenCalledWith(
            expect.anything(),
            "ri.ontology.main.1",
            "Task",
            "task-1",
            "media",
            { preview: true }
        );
    });

    const readRange = (offset: number, length?: number) =>
        Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const backend = yield* adapter;
                    const bytes = yield* backend.attachments!.read(
                        {
                            id: encodeFoundryMediaId(mediaId),
                            source: { objectType: "Task", primaryKey: "task-1", property: "media" },
                        },
                        { offset, length }
                    );
                    const blob = yield* collectByteBlob(bytes);
                    return yield* Effect.promise(() => blob.text());
                })
            )
        );
    it("requests inclusive media ranges, handles a short tail and slices only ignored requests", async () => {
        ontologyMocks.getMediaContent.mockResolvedValueOnce(
            new Response("ag", {
                status: 206,
                headers: { "content-range": "bytes 2-3/5", "content-length": "2" },
            })
        );
        await expect(readRange(2, 2)).resolves.toBe("ag");
        expect(ontologyMocks.getMediaContent).toHaveBeenLastCalledWith(
            expect.anything(),
            "ri.ontology.main.1",
            "Task",
            "task-1",
            "media",
            { preview: true },
            { Range: "bytes=2-3" }
        );
        ontologyMocks.getMediaContent.mockResolvedValueOnce(
            new Response("e", { status: 206, headers: { "content-range": "bytes 4-4/5" } })
        );
        await expect(readRange(4, 10)).resolves.toBe("e");
        ontologyMocks.getMediaContent.mockResolvedValueOnce(new Response("image"));
        await expect(readRange(3)).resolves.toBe("ge");
        expect(ontologyMocks.getMediaContent.mock.lastCall?.at(-1)).toEqual({ Range: "bytes=3-" });
        ontologyMocks.getMediaContent.mockResolvedValueOnce(
            new Response("a", { status: 206, headers: { "content-range": "bytes 2-2/5" } })
        );
        await expect(readRange(2, 0)).resolves.toBe("");
    });
    it("checks EOF even when Foundry's fetch throws away the range headers", async () => {
        ontologyMocks.getMediaContent.mockResolvedValueOnce(
            new Response(null, { status: 416, headers: { "content-range": "bytes */5" } })
        );
        await expect(readRange(6)).resolves.toBe("");
        ontologyMocks.getMediaContent.mockRejectedValueOnce({ statusCode: 416 });
        ontologyMocks.getMediaMetadata.mockResolvedValueOnce({ sizeBytes: 5, mediaType: "image/png" });
        await expect(readRange(5)).resolves.toBe("");
        ontologyMocks.getMediaContent.mockRejectedValueOnce({ statusCode: 416 });
        ontologyMocks.getMediaMetadata.mockResolvedValueOnce({ sizeBytes: 5, mediaType: "image/png" });
        await expect(readRange(2)).rejects.toBeDefined();
    });
    it("rejects misaligned and incomplete media slices", async () => {
        for (const contentRange of ["bytes 0-1/5", "bytes 2-2/5", "bytes 2-3/3", "bad"]) {
            ontologyMocks.getMediaContent.mockResolvedValueOnce(
                new Response("ag", { status: 206, headers: { "content-range": contentRange } })
            );
            await expect(readRange(2, 2)).rejects.toThrow("inconsistent media range");
        }
    });

    it("pushes image dimension selection into media set metadata", async () => {
        const attachment = {
            id: encodeFoundryMediaId(mediaId),
            type: "image/png",
        };
        mediaMocks.metadata.mockResolvedValue({
            type: "imagery",
            sizeBytes: 5,
            dimensions: { width: 800, height: 600 },
            bands: [],
            attributes: {},
        });

        await expect(getAttachmentMetadata(attachment, ["dimensions"])).resolves.toEqual({
            type: "image/png",
            size: 5,
            dimensions: { width: 800, height: 600 },
        });
        expect(mediaMocks.metadata).toHaveBeenCalledWith(
            expect.anything(),
            mediaId.mediaSetRid,
            mediaId.mediaItemRid
        );
        expect(ontologyMocks.getMediaMetadata).not.toHaveBeenCalled();
    });

    it("resolves inline media type without a Foundry request", async () => {
        const attachment = {
            id: encodeFoundryMediaId(mediaId),
            type: "image/png",
        };

        await expect(getAttachmentMetadata(attachment, ["type"])).resolves.toEqual({
            type: "image/png",
        });
        expect(mediaMocks.metadata).not.toHaveBeenCalled();
        expect(ontologyMocks.getMediaMetadata).not.toHaveBeenCalled();
    });
});

function applyNative(
    adapter: ReturnType<typeof makeFoundryOntologyBackend>,
    name: string,
    parameters: Record<string, unknown>,
    options: {
        context?: Record<string, unknown>;
        idempotencyKey?: string;
        objects?: unknown;
        attachmentUploads?: import("@party-stack/ontology-backend").AttachmentUpload[];
    }
) {
    return Effect.runPromise(
        Effect.scoped(
            Effect.flatMap(adapter, (backend) =>
                backend.applyAction({
                    id: options.idempotencyKey ?? "test-invocation",
                    name,
                    parameters,
                    attachmentUploads: options.attachmentUploads,
                })
            )
        )
    ).then((receipt) => ({ receipt, attachmentIdMappings: receipt.attachmentIdMappings }));
}

function validateNative(
    adapter: ReturnType<typeof makeFoundryOntologyBackend>,
    name: string,
    parameters: Record<string, unknown>,
    _settings: { context?: Record<string, unknown>; objects?: unknown }
) {
    return Effect.scoped(Effect.flatMap(adapter, (backend) => backend.validateAction!(name, parameters)));
}
function validateDraftNative(
    adapter: ReturnType<typeof makeFoundryOntologyBackend>,
    name: string,
    parameters: Record<string, unknown>,
    settings: { context?: Record<string, unknown>; objects?: unknown; knownParameters: readonly string[] }
) {
    return Effect.scoped(
        Effect.flatMap(adapter, (backend) =>
            backend.validateAction!(name, parameters, { knownParameters: settings.knownParameters })
        )
    );
}

describe("native Foundry failure boundaries", () => {
    const ir = {
        types: [],
        objectTypes: [],
        linkTypes: [],
        functions: [],
        actionTypes: [{ name: "edit", displayName: "Edit", parameters: [], logic: [] }],
    };

    it("rejects unknown actions before consuming or uploading attachments", async () => {
        const adapter = makeFoundryOntologyBackend({
            client: {} as OntologyClient,
            watch: false,
            ir,
        });
        const outcome = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const backend = yield* adapter;
                    return yield* Effect.result(
                        backend.applyAction({
                            id: "once",
                            name: "missing",
                            parameters: {},
                            attachmentUploads: [
                                {
                                    attachment: { id: "local" },
                                    blob: { type: "image/png", stream: Stream.never },
                                    target: Type.attachment({}).value,
                                },
                            ],
                        })
                    );
                })
            )
        );
        expect(outcome).toMatchObject({
            _tag: "Failure",
            failure: { kind: "InvalidRequest", retryable: false, actionOutcome: "not-committed" },
        });
        expect(ontologyMocks.applyWithOverrides).not.toHaveBeenCalled();
        expect(attachmentMocks.upload).not.toHaveBeenCalled();
    });

    it.each([{}, { validation: { result: "unexpected" } }])(
        "reports malformed validation responses without retrying: %j",
        async (result) => {
            ontologyMocks.applyWithOverrides.mockResolvedValue(result);
            const adapter = makeFoundryOntologyBackend({
                client: {} as OntologyClient,
                watch: false,
                ir,
            });
            const outcome = await Effect.runPromise(Effect.result(validateNative(adapter, "edit", {}, {})));
            expect(outcome).toMatchObject({
                _tag: "Failure",
                failure: { kind: "InvalidResponse", retryable: false, actionOutcome: "not-committed" },
            });
            expect(ontologyMocks.applyWithOverrides).toHaveBeenCalledOnce();
        }
    );

    it("preserves authentication failures in attachment helpers", async () => {
        attachmentMocks.get.mockRejectedValue({ statusCode: 401 });
        const adapter = makeFoundryOntologyBackend({
            client: {} as OntologyClient,
            watch: false,
            ir,
        });
        const outcome = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const backend = yield* adapter;
                    return yield* Effect.result(
                        backend.attachments!.stage!(
                            { id: "ri.attachments.main.attachment.existing" },
                            new Blob(["bytes"]),
                            { target: Type.attachment({ meta: { foundry: { kind: "attachment" } } }).value }
                        )
                    );
                })
            )
        );
        expect(outcome).toMatchObject({
            _tag: "Failure",
            failure: { kind: "Unauthenticated", retryable: false },
        });
        expect(attachmentMocks.upload).not.toHaveBeenCalled();
    });
    it("cancels VALIDATE_ONLY transport when its Effect is interrupted", async () => {
        let signal: AbortSignal | undefined;
        const fetch = vi.fn<typeof globalThis.fetch>((_input, init) => {
            signal = init?.signal ?? undefined;
            return new Promise((_resolve, reject) =>
                signal?.addEventListener("abort", () => reject(signal!.reason), { once: true })
            );
        });
        ontologyMocks.applyWithOverrides.mockImplementation((client: OntologyClient) =>
            client.fetch("https://foundry.example/validate").then(() => ({ validation: { result: "VALID" } }))
        );
        const adapter = makeFoundryOntologyBackend({
            client: { fetch } as unknown as OntologyClient,
            watch: false,
            ir,
        });
        const fiber = Effect.runFork(validateNative(adapter, "edit", {}, {}));
        try {
            await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
        } finally {
            await Effect.runPromise(Fiber.interrupt(fiber));
        }
        expect(signal?.aborted).toBe(true);
    });
});

it("keeps Foundry download cancellation alive after headers and before body consumption", async () => {
    let signal: AbortSignal | null | undefined;
    const fetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        signal = init?.signal;
        return Promise.resolve(new Response(new ReadableStream()));
    });
    ontologyMocks.getMediaContent.mockImplementation((client: OntologyClient) =>
        client.fetch("https://foundry.example/media")
    );
    const adapter = makeFoundryOntologyBackend({
        client: { fetch, ontologyRid: "ontology" } as unknown as OntologyClient,
        watch: false,
        ir: { types: [], objectTypes: [], linkTypes: [], actionTypes: [], functions: [] },
    });
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const backend = yield* adapter;
                const readScope = yield* Scope.fork(yield* Effect.scope);
                yield* Scope.provide(
                    backend.attachments!.read({
                        id: encodeFoundryMediaId({
                            mediaSetRid: "ri.mio.main.media-set.1",
                            mediaSetViewRid: "ri.mio.main.view.2",
                            mediaItemRid: "ri.mio.main.media-item.3",
                        }),
                        source: { objectType: "Task", primaryKey: "one", property: "media" },
                    }),
                    readScope
                );
                expect(signal?.aborted).toBe(false);
                yield* Scope.close(readScope, Exit.void);
                expect(signal?.aborted).toBe(true);
            })
        )
    );
});
