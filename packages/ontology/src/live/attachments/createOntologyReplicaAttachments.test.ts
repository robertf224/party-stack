import { objectExecutor, makeOntologyBackend } from "@party-stack/ontology-backend";
import { Type, AttachmentContentConstraint, slice as byteSlice } from "@party-stack/ontology-spec";
import { collectByteBlob } from "@party-stack/ontology-storage/blobs";
import { MemoryBlobBytesStore } from "@party-stack/runtime";
import { asPlatformLayer } from "@party-stack/runtime/testing";
import { Effect, Exit, Scope, Stream } from "effect";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { makeReplicaAttachments } from "../../../../ontology-replica/lib/attachments/service.js";
import { createOntologyReplica } from "../OntologyReplica.js";
import { createOntologyReplicaAttachments } from "./createOntologyReplicaAttachments.js";
import type { BlobManagerService } from "../../../../ontology-replica/lib/attachments/manager.js";
import type { OntologyIR } from "@party-stack/ontology-spec";

const ir: OntologyIR = {
    types: [],
    objectTypes: [
        {
            name: "Document",
            displayName: "Document",
            pluralDisplayName: "Documents",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "ID", type: Type.string({}) },
                { name: "file", displayName: "File", type: Type.attachment({}) },
            ],
        },
    ],
    linkTypes: [],
    actionTypes: [],
    functions: [],
};

const actionIr: OntologyIR = {
    ...ir,
    actionTypes: [
        {
            name: "uploadDocument",
            displayName: "Upload Document",
            parameters: [
                {
                    name: "file",
                    displayName: "File",
                    type: Type.attachment({}),
                },
            ],
        },
    ],
};

const scopes: Scope.Closeable[] = [];
afterEach(async () => {
    for (const scope of scopes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void));
});
const testAttachments = async (options: { ir: OntologyIR; blobManager: BlobManagerService }) => {
    const scope = Effect.runSync(Scope.make());
    scopes.push(scope);
    const attachments = await Effect.runPromise(
        Scope.provide(makeReplicaAttachments({ ir: options.ir, manager: options.blobManager }), scope)
    );
    return createOntologyReplicaAttachments({ attachments, scope, run: (work) => Effect.runPromise(work) });
};

describe("createOntologyReplicaAttachments", () => {
    it("creates attachments with an existing opaque id", async () => {
        const stage = vi.fn(() => Effect.void);
        const attachments = await testAttachments({
            ir,
            blobManager: {
                stage,
                storage: { readScoped: () => Effect.succeed(undefined) },
            } as unknown as BlobManagerService,
        });
        const file = new File(["hello"], "evidence.txt", {
            type: "text/plain",
        });

        await expect(
            attachments.create(file, {
                id: "opaque-local-id",
            })
        ).resolves.toEqual({
            attachment: {
                id: "opaque-local-id",
                type: "text/plain",
            },
        });

        expect(stage).toHaveBeenCalledWith(
            "opaque-local-id",
            expect.objectContaining({ size: 5, type: "text/plain", name: "evidence.txt" })
        );
    });

    it("rejects blobs outside a target's allowed media types", async () => {
        const constrainedIr: OntologyIR = {
            ...ir,
            objectTypes: [
                {
                    ...ir.objectTypes[0]!,
                    properties: [
                        ir.objectTypes[0]!.properties[0]!,
                        {
                            name: "file",
                            displayName: "File",
                            type: Type.attachment({
                                constraint: {
                                    content: AttachmentContentConstraint.image({
                                        mediaTypes: ["image/png", "image/jpeg"],
                                    }),
                                },
                            }),
                        },
                    ],
                },
            ],
        };
        const stage = vi.fn();
        const attachments = await testAttachments({
            ir: constrainedIr,
            blobManager: { stage } as unknown as BlobManagerService,
        });

        await expect(
            attachments.create(new Blob(["pdf"], { type: "application/pdf" }), {
                target: {
                    kind: "objectProperty",
                    objectType: "Document",
                    property: "file",
                },
            })
        ).rejects.toThrow('Attachment media type "application/pdf" is not allowed by the target.');
        expect(stage).not.toHaveBeenCalled();
    });

    it("enforces cheap attachment constraints before staging", async () => {
        const constrainedIr: OntologyIR = {
            ...ir,
            objectTypes: [
                {
                    ...ir.objectTypes[0]!,
                    properties: [
                        ir.objectTypes[0]!.properties[0]!,
                        {
                            name: "file",
                            displayName: "File",
                            type: Type.attachment({
                                constraint: {
                                    size: { max: 10 },
                                    content: AttachmentContentConstraint.image({
                                        dimensions: {
                                            width: { max: 100 },
                                        },
                                    }),
                                },
                            }),
                        },
                    ],
                },
            ],
        };
        const stage = vi.fn(() => Effect.void);
        const attachments = await testAttachments({
            ir: constrainedIr,
            blobManager: { stage } as unknown as BlobManagerService,
        });

        await expect(
            attachments.create(new Blob(["avif"], { type: "image/avif" }), {
                target: {
                    kind: "objectProperty",
                    objectType: "Document",
                    property: "file",
                },
            })
        ).rejects.toThrow('Attachment media type "image/avif" is not allowed by the target.');
        await expect(
            attachments.create(new Blob(["12345678901"], { type: "image/png" }), {
                target: {
                    kind: "objectProperty",
                    objectType: "Document",
                    property: "file",
                },
            })
        ).rejects.toThrow("Attachment size 11 is outside the allowed range.");
        await expect(
            attachments.create(new Blob(["image"], { type: "image/png" }), {
                target: {
                    kind: "objectProperty",
                    objectType: "Document",
                    property: "file",
                },
            })
        ).resolves.toMatchObject({
            attachment: { id: expect.any(String) },
        });
        expect(stage).toHaveBeenCalledOnce();
    });

    it("starts eager materialization in the background when the adapter supports it", async () => {
        const runtime = {
            owner: "test-user",
            namespace: "eager-attachment",
            blobBytes: new MemoryBlobBytesStore(),
        };
        const materialized: string[] = [];
        let finishMaterialization: (() => void) | undefined;
        const materializationStarted = new Promise<void>((resolve) => {
            finishMaterialization = resolve;
        });
        let resolveMaterializationStarted: (() => void) | undefined;
        const materializationStartedSignal = new Promise<void>((resolve) => {
            resolveMaterializationStarted = resolve;
        });
        const backendAdapter = Effect.succeed(
            makeOntologyBackend({
                ir,
                name: "test",
                sourceId: "test",
                supportsIdempotency: false,
                execute: objectExecutor(() => Effect.succeed({ rows: [], complete: true })),
                applyAction: () => Effect.die("Unexpected action"),
                executeFunction: () => Effect.die("Unexpected query"),
                attachments: {
                    stage: (attachment, blob) =>
                        Effect.promise(async () => {
                            resolveMaterializationStarted?.();
                            await materializationStarted;
                            materialized.push(
                                `${attachment.id}:${await (await Effect.runPromise(collectByteBlob(blob))).text()}`
                            );
                            return attachment;
                        }),
                    read: () => Effect.die("unexpected content read"),
                    metadata: () => Effect.die("unexpected metadata read"),
                },
            })
        );
        const ontology = await createOntologyReplica({
            ir,
            backend: backendAdapter,
            platform: asPlatformLayer(() => runtime),
        });

        const creation = await ontology.attachments.create(new Blob(["hello"]), {
            id: "attachment-1",
            target: {
                kind: "objectProperty",
                objectType: "Document",
                property: "file",
            },
            eager: true,
        });

        expect(creation.attachment.id).toBe("attachment-1");
        expect(creation.isMaterialized).toBeDefined();
        await materializationStartedSignal;
        await expect(
            ontology.attachments.blob(creation.attachment).then((blob) => blob.text())
        ).resolves.toBe("hello");
        expect(materialized).toEqual([]);
        finishMaterialization?.();
        await creation.isMaterialized;
        expect(materialized).toEqual(["attachment-1:hello"]);
        await expect(
            ontology.attachments.blob(creation.attachment).then((blob) => blob.text())
        ).resolves.toBe("hello");
    });

    it("reopens the requested slice, keeps partial reads out of full coverage and reuses a cached file", async () => {
        const bytes = new MemoryBlobBytesStore();
        const calls: unknown[] = [];
        const original = new Blob(["abcdef"]);
        const ontology = await createOntologyReplica({
            ir,
            platform: asPlatformLayer(() => ({ owner: "reader", namespace: "slices", blobBytes: bytes })),
            backend: Effect.succeed(
                makeOntologyBackend({
                    ir,
                    name: "test",
                    sourceId: "test",
                    supportsIdempotency: false,
                    execute: objectExecutor(() => Effect.succeed({ rows: [], complete: true })),
                    applyAction: () => Effect.die("unexpected action"),
                    executeFunction: () => Effect.die("unexpected function"),
                    attachments: {
                        read: (_value, range) => {
                            calls.push(range);
                            return Effect.succeed(
                                range
                                    ? original.slice(
                                          range.offset,
                                          (range.offset ?? 0) + (range.length ?? Infinity)
                                      )
                                    : original
                            );
                        },
                        metadata: () => Effect.die("unexpected metadata lookup"),
                    },
                })
            ),
        });
        try {
            const file = { id: "media" };
            const range = { offset: 2, length: 3 };
            const slice = await ontology.attachments.open(byteSlice(file, range));
            for (let i = 0; i < 2; i++) {
                expect(await (await Effect.runPromise(collectByteBlob(slice))).text()).toBe("cde");
            }
            expect(bytes.blobs.size).toBe(1);
            expect(await (await ontology.attachments.blob(file)).text()).toBe("abcdef");
            const cached = await ontology.attachments.open(file, { range: { offset: 4 } });
            expect(cached.size).toBe(2);
            expect(await (await Effect.runPromise(collectByteBlob(cached))).text()).toBe("ef");
            await expect(ontology.attachments.open(file, { range: { length: -1 } })).rejects.toThrow(
                "Invalid byte range"
            );
            expect(calls).toEqual([range, { offset: 0, length: 2 }, { offset: 5, length: undefined }]);
        } finally {
            await ontology.cleanup();
        }
    });

    it("can stage targetless attachments with local ids", async () => {
        const runtime = {
            owner: "test-user",
            namespace: "targetless-attachment",
            blobBytes: new MemoryBlobBytesStore(),
        };
        const backendAdapter = Effect.succeed(
            makeOntologyBackend({
                ir,
                name: "test",
                sourceId: "test",
                supportsIdempotency: false,
                execute: objectExecutor(() => Effect.succeed({ rows: [], complete: true })),
                applyAction: () => Effect.die("Unexpected action"),
                executeFunction: () => Effect.die("Unexpected query"),
            })
        );
        const ontology = await createOntologyReplica({
            ir,
            backend: backendAdapter,
            platform: asPlatformLayer(() => runtime),
        });

        const creation = await ontology.attachments.create(new Blob(["hello"]));

        expect(creation.attachment.id).toHaveLength(36);
        expect(creation.isMaterialized).toBeUndefined();
        await expect(
            ontology.attachments.blob(creation.attachment).then((blob) => blob.text())
        ).resolves.toBe("hello");
    });

    it("silently skips eager materialization when unsupported", async () => {
        const runtime = {
            owner: "test-user",
            namespace: "unsupported-attachment",
            blobBytes: new MemoryBlobBytesStore(),
        };
        const backendAdapter = Effect.succeed(
            makeOntologyBackend({
                ir,
                name: "test",
                sourceId: "test",
                supportsIdempotency: false,
                execute: objectExecutor(() => Effect.succeed({ rows: [], complete: true })),
                applyAction: () => Effect.die("Unexpected action"),
                executeFunction: () => Effect.die("Unexpected query"),
            })
        );
        const ontology = await createOntologyReplica({
            ir,
            backend: backendAdapter,
            platform: asPlatformLayer(() => runtime),
        });

        const creation = await ontology.attachments.create(new Blob(["hello"]), {
            target: {
                kind: "objectProperty",
                objectType: "Document",
                property: "file",
            },
            eager: true,
        });

        expect(creation.isMaterialized).toBeUndefined();
        await expect(
            ontology.attachments.blob(creation.attachment).then((blob) => blob.text())
        ).resolves.toBe("hello");
    });

    it("applies attachment id mappings returned by actions", async () => {
        const runtime = {
            owner: "test-user",
            namespace: "attachment-mapping",
            blobBytes: new MemoryBlobBytesStore(),
        };
        const backendAdapter = Effect.succeed(
            makeOntologyBackend({
                ir,
                name: "test",
                sourceId: "test",
                supportsIdempotency: false,
                execute: objectExecutor(() => Effect.succeed({ rows: [], complete: true })),
                applyAction: (action) =>
                    Effect.succeed({
                        operationId: action.id,
                        outcome: "committed",
                        affected: [],
                        attachmentIdMappings: [{ localId: "local-id", remoteId: "remote-id" }],
                    }),
                executeFunction: () => Effect.die("Unexpected query"),
            })
        );
        const ontology = await createOntologyReplica({
            ir: actionIr,
            backend: backendAdapter,
            platform: asPlatformLayer(() => runtime),
        });
        const { attachment } = await ontology.attachments.create(new Blob(["hello"]), {
            id: "local-id",
            target: {
                kind: "objectProperty",
                objectType: "Document",
                property: "file",
            },
        });

        const uploadDocument = ontology.actions.uploadDocument;
        expect(uploadDocument).toBeDefined();

        await uploadDocument!({
            file: attachment,
        });

        await expect(
            ontology.attachments
                .blob({
                    ...attachment,
                    id: "remote-id",
                })
                .then((blob) => blob.text())
        ).resolves.toBe("hello");
    });
});

it("SDK source cancellation releases an acquired but unconsumed native read", async () => {
    let active = 0;
    const attachments = await testAttachments({
        ir,
        blobManager: {
            open: () =>
                Effect.acquireRelease(
                    Effect.sync(() => {
                        active++;
                        return { type: "text/plain", stream: Stream.make(new Uint8Array([1])) };
                    }),
                    () =>
                        Effect.sync(() => {
                            active--;
                        })
                ),
        } as unknown as BlobManagerService,
    });
    const abort = new AbortController();
    await attachments.open({ id: "file" }, { signal: abort.signal });
    expect(active).toBe(1);
    abort.abort();
    await vi.waitFor(() => expect(active).toBe(0));
    const next = await attachments.open({ id: "file" });
    expect(active).toBe(1);
    expect((await Effect.runPromise(collectByteBlob(next))).size).toBe(1);
    expect(active).toBe(0);
    // Reopening a durable SDK source acquires a fresh scope after the first EOF.
    expect((await Effect.runPromise(collectByteBlob(next))).size).toBe(1);
    expect(active).toBe(0);
    await attachments.open({ id: "file" });
    expect(active).toBe(1);
    await Effect.runPromise(Scope.close(scopes[0]!, Exit.void));
    expect(active).toBe(0);
});
