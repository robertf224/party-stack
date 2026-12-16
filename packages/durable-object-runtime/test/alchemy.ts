import { makeHelpers } from "@alchemy.run/cloudflare/R2/BucketBinding";
import { makeReadWrite } from "@alchemy.run/cloudflare/R2/ReadWriteBucketBinding";
import {
    DurableObjectState,
    fromDurableObjectState,
} from "@alchemy.run/cloudflare/Workers/DurableObjectState";
import { o } from "@party-stack/ontology";
import { BackendError } from "@party-stack/ontology-backend";
import { makeOwnedBackend } from "@party-stack/ontology-backend/owned";
import { collectByteBlob, byteChunks } from "@party-stack/ontology-storage/blobs";
import { sqliteOntologyConformanceIR } from "@party-stack/ontology/testing/sqlite";
import { Runtime, RuntimePartition } from "@party-stack/runtime";
import { RuntimeContext } from "alchemy/RuntimeContext";
import { DurableObject } from "cloudflare:workers";
import { Deferred, Effect, Fiber, Result, Stream } from "effect";
import { makeAlchemyOntology } from "../src/alchemy/index.js";
import { r2Prefix } from "../src/r2Keys.js";
import { makeDurableObjectOntologyStorage, makeR2Bytes } from "../src/storage.js";
import { testBucket, withTestRuntime } from "./bindings.js";
import { runOntologyResource, type ResourceResult } from "./resource.js";
import type { Bucket } from "@alchemy.run/cloudflare/R2/Bucket";
import type { OwnedBackendOptions } from "@party-stack/ontology-backend/owned";

interface Environment {
    BLOBS: R2Bucket;
}

/** Real Alchemy binding clients over workerd SQLite and R2; no cloud deployment. */
export class AlchemyOntologyTest extends DurableObject<Environment> {
    runResource(disabled: boolean): Promise<ResourceResult> {
        return Effect.runPromise(
            Effect.scoped(
                runOntologyResource(
                    this.ctx as unknown as Parameters<typeof runOntologyResource>[0],
                    this.env.BLOBS,
                    disabled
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
                        const { blobs } = yield* makeDurableObjectOntologyStorage({
                            storage: state.storage,
                            ontologyId: "crash",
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
                        const { blobs } = yield* makeDurableObjectOntologyStorage({
                            storage: state.storage,
                            ontologyId: "crash",
                            bytes,
                        });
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
                        const storage = yield* makeDurableObjectOntologyStorage({
                            storage: state.storage,
                            ontologyId: "crash",
                            bytes,
                        });
                        const before = yield* storage.blobs.metadata("interrupted");
                        const runtime = yield* Runtime.make({
                            tables: storage.tables,
                            blobBytes: storage.bytes,
                        }).pipe(
                            Effect.provideService(RuntimePartition, { owner: "fixture", namespace: "crash" })
                        );
                        yield* makeOwnedBackend({
                            ir: sqliteOntologyConformanceIR,
                            namespace: "crash",
                            blobs: storage.blobs,
                            maintenance: false,
                        }).pipe(Effect.provideService(Runtime, runtime));
                        const recovered = yield* storage.blobs.metadata("interrupted");
                        const collected = yield* storage.blobs.collectGarbage({
                            olderThanMs: 0,
                            orphanGraceMs: 0,
                        });
                        const prefix = yield* Effect.promise(() =>
                            r2Prefix({ installationId: state.id.toString(), ontologyId: "crash" })
                        );
                        const remaining = yield* Effect.promise(() => bucket.list({ prefix }));
                        yield* storage.blobs.stage("interrupted", new Blob(["recovered"]));
                        const content = yield* storage.blobs.read("interrupted");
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
        // Runtime binding helpers use only the resource's logical binding name.
        const bucket = makeReadWrite(
            makeHelpers({ BLOBS: this.env.BLOBS }, { LogicalId: "BLOBS" } as Bucket)
        );
        const definition = {
            ...sqliteOntologyConformanceIR,
            actionTypes: [
                ...sqliteOntologyConformanceIR.actionTypes,
                {
                    name: "removeAsset",
                    displayName: "Remove asset",
                    parameters: [{ name: "id", displayName: "ID", type: o.string({}) }],
                    logic: [],
                },
                {
                    name: "rejectAsset",
                    displayName: "Reject asset",
                    parameters: [{ name: "attachment", displayName: "Attachment", type: o.attachment({}) }],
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
                    const options = { ir: definition, bucket, ontologyId: "alchemy", mutators };
                    const { backend, blobs } = yield* makeAlchemyOntology(options);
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
                    const protectedCount = yield* blobs.collectGarbage({ olderThanMs: 0, orphanGraceMs: 0 });
                    const reopened = yield* makeAlchemyOntology(options);
                    const content = yield* reopened.backend.attachments!.read(upload.attachment);
                    const contentBlob = yield* collectByteBlob(content);
                    const text = yield* Effect.promise(() => contentBlob.text());
                    yield* reopened.backend.applyAction({
                        id: "remove-one",
                        name: "removeAsset",
                        parameters: { id: "first" },
                    });
                    const stillShared = yield* blobs.collectGarbage({ olderThanMs: 0, orphanGraceMs: 0 });
                    yield* reopened.backend.applyAction({
                        id: "remove-two",
                        name: "removeAsset",
                        parameters: { id: "second" },
                    });
                    const collected = yield* blobs.collectGarbage({ olderThanMs: 0, orphanGraceMs: 0 });
                    const missing = yield* Effect.result(
                        reopened.backend.attachments!.read(upload.attachment)
                    );
                    const rejected = yield* Effect.result(
                        backend.applyAction({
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
            ).pipe(
                Effect.provideService(
                    DurableObjectState,
                    fromDurableObjectState(
                        // Alchemy and the test runner currently ship different Workers type versions.
                        this.ctx as unknown as Parameters<typeof fromDurableObjectState>[0]
                    )
                ),
                Effect.provideService(RuntimeContext, {
                    Type: "Cloudflare.Worker",
                    id: "alchemy-test",
                    env: { BLOBS: this.env.BLOBS },
                    get: () => Effect.succeed(undefined),
                    set: (id) => Effect.succeed(id),
                })
            )
        );
    }
}
