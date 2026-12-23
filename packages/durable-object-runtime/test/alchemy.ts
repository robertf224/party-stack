import { Type } from "@party-stack/ontology";
import { BackendError } from "@party-stack/ontology-backend";
import { makeOwnedBackend } from "@party-stack/ontology-backend/owned";
import {
    collectByteBlob,
    byteChunks,
    exclusiveOwnerLiveness,
    makeBlobStorage,
} from "@party-stack/ontology-storage/blobs";
import { sqliteOntologyConformanceIR } from "@party-stack/ontology/testing/sqlite";
import { Runtime } from "@party-stack/runtime";
import { DurableObject } from "cloudflare:workers";
import { Deferred, Effect, Exit, Fiber, Result, Scope, Stream } from "effect";
import { makeDurableObjectRuntime } from "../src/index.js";
import { r2Prefix } from "../src/r2Keys.js";
import { makeR2Bytes } from "../src/storage.js";
import { testBucket, withTestRuntime } from "./bindings.js";
import { runOntologyResource, type ResourceResult } from "./resource.js";
import type { OwnedBackendOptions } from "@party-stack/ontology-backend/owned";

interface Environment {
    BLOBS: R2Bucket;
}

/** Real Alchemy binding clients over workerd SQLite and R2; no cloud deployment. */
export class AlchemyOntologyTest extends DurableObject<Environment> {
    runResource(hourly: boolean, enableRealtime?: boolean): Promise<ResourceResult> {
        return Effect.runPromise(
            Effect.scoped(
                runOntologyResource(
                    this.ctx as unknown as Parameters<typeof runOntologyResource>[0],
                    this.env.BLOBS,
                    hourly,
                    enableRealtime
                )
            )
        );
    }

    crashAfterWrite() {
        const state = this.ctx;
        const bucket = this.env.BLOBS;
        return Effect.runPromise(
            withTestRuntime(
                Effect.scoped(
                    Effect.gen(function* () {
                        const bytes = yield* makeR2Bytes({
                            bucket: testBucket(bucket),
                            installationId: state.id.toString(),
                            ontologyId: "crash",
                        });
                        const runtime = yield* makeDurableObjectRuntime({
                            storage: state.storage,
                            owner: state.id.toString(),
                            namespace: "crash",
                            bytes: {
                                ...bytes,
                                write: (id, value) =>
                                    bytes
                                        .write(id, value)
                                        .pipe(
                                            Effect.andThen(
                                                Effect.sync(() =>
                                                    state.abort("Intentional crash after R2 write")
                                                )
                                            )
                                        ),
                            },
                        });
                        const { blobs } = yield* makeOwnedBackend({
                            ir: sqliteOntologyConformanceIR,
                            ownerLiveness: exclusiveOwnerLiveness(state.storage),
                        }).pipe(Effect.provideService(Runtime, runtime));
                        yield* blobs.stage("interrupted", new Blob(["unpublished"]));
                    })
                ),
                bucket
            )
        );
    }

    crashDuringRead() {
        const state = this.ctx;
        const bucket = this.env.BLOBS;
        return Effect.runPromise(
            withTestRuntime(
                Effect.scoped(
                    Effect.gen(function* () {
                        const bytes = yield* makeR2Bytes({
                            bucket: testBucket(bucket),
                            installationId: state.id.toString(),
                            ontologyId: "crash",
                        });
                        const runtime = yield* makeDurableObjectRuntime({
                            storage: state.storage,
                            owner: state.id.toString(),
                            namespace: "crash",
                            bytes,
                        });
                        const { blobs } = yield* makeOwnedBackend({
                            ir: sqliteOntologyConformanceIR,
                            ownerLiveness: exclusiveOwnerLiveness(state.storage),
                        }).pipe(Effect.provideService(Runtime, runtime));
                        yield* blobs.stage("interrupted", new Blob(["reader"]));
                        yield* blobs.readScoped("interrupted");
                        yield* Effect.sync(() => state.abort("Intentional crash during scoped read"));
                    })
                ),
                bucket
            )
        );
    }

    recoverAfterCrash() {
        const state = this.ctx;
        const bucket = this.env.BLOBS;
        return Effect.runPromise(
            withTestRuntime(
                Effect.scoped(
                    Effect.gen(function* () {
                        const bytes = yield* makeR2Bytes({
                            bucket: testBucket(bucket),
                            installationId: state.id.toString(),
                            ontologyId: "crash",
                        });
                        const runtime = yield* makeDurableObjectRuntime({
                            storage: state.storage,
                            owner: state.id.toString(),
                            namespace: "crash",
                            bytes,
                        });
                        // Inspect the interrupted write before makeOwnedBackend runs recovery.
                        const blobs = yield* makeBlobStorage({
                            namespace: runtime.namespace,
                            tables: runtime.tables,
                            bytes: runtime.bytes,
                            attachmentBytesRetentionMode: "authoritative",
                            ...exclusiveOwnerLiveness(state.storage),
                        });
                        const before = yield* blobs.metadata("interrupted");
                        yield* makeOwnedBackend({ ir: sqliteOntologyConformanceIR, blobs }).pipe(
                            Effect.provideService(Runtime, runtime)
                        );
                        const recovered = yield* blobs.metadata("interrupted");
                        const collected = yield* blobs.collectGarbage({
                            olderThanMs: 0,
                            orphanGraceMs: 0,
                        });
                        const prefix = yield* Effect.promise(() =>
                            r2Prefix({ installationId: state.id.toString(), ontologyId: "crash" })
                        );
                        const remaining = yield* Effect.promise(() => bucket.list({ prefix }));
                        yield* blobs.stage("interrupted", new Blob(["recovered"]));
                        const content = yield* blobs.read("interrupted");
                        return {
                            wasWriting: Boolean(before?.writing),
                            writing: Boolean(recovered?.writing),
                            collected,
                            remaining: remaining.objects.length,
                            content: yield* Effect.promise(() => content!.text()),
                        };
                    })
                ),
                bucket
            )
        );
    }

    runStreamingBytes() {
        const bucket = this.env.BLOBS;
        return Effect.runPromise(
            withTestRuntime(
                Effect.scoped(
                    Effect.gen(function* () {
                        const bytes = yield* makeR2Bytes({
                            bucket: testBucket(bucket),
                            installationId: "stream-tests",
                            ontologyId: "bytes",
                        });
                        const stream = Stream.fromIterable(
                            Array.from({ length: 160 }, (_, index) => index),
                            { chunkSize: 1 }
                        ).pipe(Stream.map((index) => new Uint8Array(64 * 1024).fill(index)));
                        yield* bytes.write("unknown", { stream, type: "application/octet-stream" });
                        const source = yield* bytes.read("unknown");
                        if (!source) return yield* Effect.die("Missing streamed R2 object.");
                        const received = yield* byteChunks(source).pipe(
                            Stream.runFold(
                                () => 0,
                                (total, chunk) => total + chunk.length
                            )
                        );
                        const started = yield* Deferred.make<void>();
                        const pending = Stream.concat(
                            Stream.fromEffect(
                                Deferred.succeed(started, undefined).pipe(
                                    Effect.as(new Uint8Array(64 * 1024))
                                )
                            ),
                            Stream.never
                        );
                        const writer = yield* Effect.forkScoped(
                            bytes.write("cancelled", { stream: pending, size: 1024 * 1024, type: "" })
                        );
                        yield* Deferred.await(started);
                        yield* Fiber.interrupt(writer);
                        return {
                            received,
                            cancelledMissing: (yield* bytes.read("cancelled")) === undefined,
                        };
                    })
                ),
                bucket
            )
        );
    }

    runRetention() {
        const state = this.ctx;
        const bucket = this.env.BLOBS;
        const definition = {
            ...sqliteOntologyConformanceIR,
            actionTypes: [
                ...sqliteOntologyConformanceIR.actionTypes,
                {
                    name: "removeAsset",
                    displayName: "Remove asset",
                    parameters: [{ name: "id", displayName: "ID", type: Type.string({}) }],
                    logic: [],
                },
                {
                    name: "rejectAsset",
                    displayName: "Reject asset",
                    parameters: [
                        { name: "attachment", displayName: "Attachment", type: Type.attachment({}) },
                    ],
                    logic: [],
                },
            ],
        };
        return Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const mutators: NonNullable<OwnedBackendOptions["mutators"]> = {
                        removeAsset: (tx, request) => tx.delete("Asset", request.parameters.id as string),
                        rejectAsset: () =>
                            Effect.fail(
                                new BackendError({
                                    operation: "applyAction",
                                    kind: "ValidationFailed",
                                    message: "Rejected by the application",
                                    retryable: false,
                                    actionOutcome: "not-committed",
                                })
                            ),
                    };
                    const client = testBucket(bucket);
                    const get = client.get;
                    const ranges: unknown[] = [];
                    client.get = (key, options) => {
                        if (options?.range) ranges.push(options.range);
                        return get(key, options);
                    };
                    const runtime = yield* makeDurableObjectRuntime({
                        storage: state.storage,
                        owner: state.id.toString(),
                        namespace: "alchemy",
                        bytes: yield* makeR2Bytes({
                            bucket: client,
                            installationId: state.id.toString(),
                            ontologyId: "alchemy",
                        }),
                    });
                    const open = makeOwnedBackend({
                        ir: definition,
                        mutators,
                        ownerLiveness: exclusiveOwnerLiveness(state.storage),
                    }).pipe(Effect.provideService(Runtime, runtime));
                    const first = yield* Scope.fork(yield* Effect.scope);
                    const backend = yield* open.pipe(Scope.provide(first));
                    const upload = {
                        attachment: { id: "shared" },
                        blob: new File(["shared bytes"], "shared.txt", { type: "text/plain" }),
                        target: {},
                    };
                    yield* backend.applyAction({
                        id: "one",
                        name: "createAsset",
                        parameters: { id: "first", attachment: upload.attachment },
                        attachmentUploads: [upload],
                    });
                    yield* backend.applyAction({
                        id: "two",
                        name: "createAsset",
                        parameters: { id: "second", attachment: upload.attachment },
                        attachmentUploads: [upload],
                    });
                    const conflict = yield* Effect.result(
                        backend.applyAction({
                            id: "conflicting-upload",
                            name: "createAsset",
                            parameters: { id: "third", attachment: upload.attachment },
                            attachmentUploads: [{ ...upload, blob: new Blob(["different bytes"]) }],
                        })
                    );
                    const range = yield* backend.attachments!.read(upload.attachment, {
                        offset: 7,
                        length: 5,
                    });
                    const rangeBlob = yield* collectByteBlob(range);
                    const rangeText = yield* Effect.promise(() => rangeBlob.text());
                    const protectedCount = yield* backend.blobs.collectGarbage({
                        olderThanMs: 0,
                        orphanGraceMs: 0,
                    });
                    yield* Scope.close(first, Exit.void);
                    const reopened = yield* open;
                    const { blobs } = reopened;
                    const content = yield* reopened.attachments!.read(upload.attachment);
                    const contentBlob = yield* collectByteBlob(content);
                    const text = yield* Effect.promise(() => contentBlob.text());
                    yield* reopened.applyAction({
                        id: "remove-one",
                        name: "removeAsset",
                        parameters: { id: "first" },
                    });
                    const stillShared = yield* blobs.collectGarbage({ olderThanMs: 0, orphanGraceMs: 0 });
                    yield* reopened.applyAction({
                        id: "remove-two",
                        name: "removeAsset",
                        parameters: { id: "second" },
                    });
                    const collected = yield* blobs.collectGarbage({ olderThanMs: 0, orphanGraceMs: 0 });
                    const missing = yield* Effect.result(reopened.attachments!.read(upload.attachment));
                    const rejected = yield* Effect.result(
                        reopened.applyAction({
                            id: "rejected",
                            name: "rejectAsset",
                            parameters: { attachment: { id: "orphan" } },
                            attachmentUploads: [{ ...upload, attachment: { id: "orphan" } }],
                        })
                    );
                    const orphanCount = yield* blobs.collectGarbage({ olderThanMs: 0, orphanGraceMs: 0 });
                    yield* blobs.stage("empty", new Blob([]));
                    const empty = yield* blobs.read("empty");
                    const emptyText = yield* Effect.promise(() => empty!.text());
                    return {
                        conflict: Result.isFailure(conflict) && conflict.failure.kind === "Conflict",
                        ranges,
                        rangeText,
                        emptyText,
                        protectedCount,
                        text,
                        stillShared,
                        collected,
                        missing: Result.isFailure(missing),
                        rejected: Result.isFailure(rejected),
                        orphanCount,
                    };
                })
            ).pipe((effect) => withTestRuntime(effect, bucket))
        );
    }
}
