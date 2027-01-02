import { assert, it } from "@effect/vitest";
import { objectExecutor, BackendError, makeOntologyBackend } from "@party-stack/ontology-backend";
import { mediaTypeCheck } from "@party-stack/ontology-spec";
import { Type, type OntologyIR } from "@party-stack/ontology-spec";
import * as q from "@party-stack/ontology-spec/query/ir";
import { byteSource, collectByteBlob, makeBlobStorage } from "@party-stack/ontology-storage/blobs";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { MemoryBlobBytesStore } from "@party-stack/runtime";
import { Effect, Stream } from "effect";
import { makeReplica } from "../service.js";
import { resolveActionUploads, resolveFunctionUploads } from "./index.js";
import type { AttachmentUpload } from "@party-stack/ontology-backend";

const image = Type.attachment({
    checks: [
        { test: q.gte(q.metadata(q.input("value"), "size"), q.literal(3)) },
        mediaTypeCheck(["image/jpeg"]),
    ],
});
const document = Type.attachment({
    checks: [{ test: q.lte(q.metadata(q.input("value"), "size"), q.literal(4)) }],
});
const ir: OntologyIR = {
    types: [],
    objectTypes: [],
    actionTypes: [
        {
            name: "save",
            displayName: "Save",
            parameters: [{ name: "page", displayName: "Page", type: image }],
        },
    ],
    linkTypes: [],
    functions: [
        {
            name: "scan",
            displayName: "Scan",
            parameters: [
                {
                    name: "bundle",
                    displayName: "Bundle",
                    type: Type.struct({
                        fields: [
                            { name: "pages", displayName: "Pages", type: Type.list({ elementType: image }) },
                            {
                                name: "extra",
                                displayName: "Extra",
                                type: Type.union({
                                    variants: [
                                        { name: "photo", type: image },
                                        { name: "document", type: document },
                                    ],
                                }),
                            },
                        ],
                    }),
                },
            ],
            returnType: Type.string({}),
        },
    ],
};

const fixture = Effect.fnUntraced(function* (storage: boolean) {
    const tables = yield* Memory.make();
    const blobs = storage
        ? yield* makeBlobStorage({ namespace: "files", tables, bytes: new MemoryBlobBytesStore() })
        : undefined;
    const calls: Array<{ parameters: Record<string, unknown>; uploads: readonly AttachmentUpload[] }> = [];
    const replica = yield* makeReplica({
        namespace: "inputs",
        ir,
        tables,
        blobs,
        backend: makeOntologyBackend({
            ir,
            name: "scanner",
            sourceId: "scanner",
            supportsIdempotency: false,
            attachments: {
                read: () => Effect.die("Unexpected remote read"),
                metadata: () => Effect.die("Unexpected remote metadata"),
            },
            applyAction: ({ id, attachmentUploads = [] }) =>
                Effect.succeed({
                    operationId: id,
                    outcome: "committed" as const,
                    affected: [],
                    attachmentIdMappings: attachmentUploads.map(({ attachment }) => ({
                        localId: attachment.id,
                        remoteId: "provider-page",
                    })),
                }),
            execute: objectExecutor(() => Effect.die("Unexpected load")),
            executeFunction: (_, parameters, uploads = []) =>
                Effect.gen(function* () {
                    calls.push({ parameters, uploads });
                    return yield* Effect.forEach(uploads, (upload) =>
                        collectByteBlob(upload.blob).pipe(
                            Effect.orDie,
                            Effect.flatMap((file) => Effect.promise(() => file.text()))
                        )
                    );
                }),
        }),
    });
    return { replica, blobs, calls };
});

const photo = new File(["photo"], "page.jpg", { type: "image/jpeg" });
const pdf = new Blob(["pdf"], { type: "application/pdf" });
const extra = (value: unknown) => ({ kind: "document", value });

it.effect("functions accept mixed inline files at their declared positions without local storage", () =>
    Effect.gen(function* () {
        const { replica, calls } = yield* fixture(false);
        const input = { bundle: { pages: [photo, { id: "remote" }], extra: extra(pdf) } };
        assert.deepStrictEqual(yield* replica.executeFunction("scan", input), ["photo", "pdf"]);
        const { parameters, uploads } = calls[0]!;
        assert.deepStrictEqual(
            uploads.map((entry) => entry.target),
            [image.value, document.value]
        );
        assert.strictEqual(uploads[0]!.blob, photo);
        assert.deepStrictEqual(parameters, {
            bundle: {
                pages: [uploads[0]!.attachment, { id: "remote" }],
                extra: extra(uploads[1]!.attachment),
            },
        });
        assert.strictEqual(input.bundle.pages[0], photo);
        assert.isEmpty(yield* replica.outbox.entries);
        for (const bundle of [
            { pages: photo, extra: extra(pdf) },
            { pages: [pdf], extra: extra(pdf) },
            { pages: [photo], extra: extra(photo) },
            { pages: [photo], extra: { kind: "photo", value: pdf } },
        ]) {
            const error = yield* Effect.flip(replica.executeFunction("scan", { bundle }));
            assert.strictEqual(error.kind, "InvalidRequest");
        }
        assert.lengthOf(calls, 1);
    })
);

it.effect(
    "functions preserve incoming stream order, reuse staged handles and never persist inline files",
    () =>
        Effect.gen(function* () {
            const { replica, blobs, calls } = yield* fixture(true);
            const { attachment } = yield* replica.attachments.create(photo);
            const bundle = {
                pages: [attachment, { id: "page" }, attachment, photo],
                extra: extra({ id: "doc" }),
            };
            const received = [
                { attachment: { id: "doc" }, blob: pdf, target: image.value },
                { attachment: { id: "page" }, blob: photo },
            ];
            const result = yield* replica.executeFunction("scan", { bundle }, received);
            assert.deepStrictEqual(result, ["pdf", "photo", "photo", "photo"]);
            const [doc, page, inline, staged] = calls[0]!.uploads;
            assert.strictEqual(doc!.attachment.id, "doc");
            assert.strictEqual(page!.attachment.id, "page");
            assert.strictEqual(inline!.blob, photo);
            assert.strictEqual(staged!.attachment.id, attachment.id);
            assert.deepStrictEqual(doc!.target, document.value);
            assert.lengthOf(yield* blobs!.records(), 1);
            const again = yield* replica.executeFunction("scan", { bundle: { pages: [attachment] } });
            assert.deepStrictEqual(again, ["photo"]);
            const reused = { pages: [attachment], extra: extra(attachment) };
            const error = yield* Effect.flip(replica.executeFunction("scan", { bundle: reused }));
            assert.strictEqual(error.kind, "InvalidRequest");
            assert.lengthOf(calls, 2);
        })
);

it.effect("a function reuses an action's remote ID without uploading again or changing local handles", () =>
    Effect.gen(function* () {
        const { replica, calls } = yield* fixture(true);
        const { attachment } = yield* replica.attachments.create(photo);
        const localId = attachment.id;
        const receipt = yield* replica.actions.apply({
            id: "save-page",
            name: "save",
            parameters: { page: attachment },
        });
        assert.deepStrictEqual(receipt.attachmentIdMappings, [{ localId, remoteId: "provider-page" }]);

        const other = { id: "other-page" };
        const bundle = { pages: [attachment, other, attachment], extra: extra({ id: "doc" }) };
        yield* replica.executeFunction("scan", { bundle });
        const remote = { ...attachment, id: "provider-page" };
        assert.deepStrictEqual(calls, [
            { parameters: { bundle: { ...bundle, pages: [remote, other, remote] } }, uploads: [] },
        ]);
        assert.deepStrictEqual(
            bundle.pages.map((page) => page.id),
            [localId, other.id, localId]
        );
    })
);

it.effect("proxies reject duplicate, unreferenced and incorrectly typed function uploads", () =>
    Effect.gen(function* () {
        const attachment = { id: "file" };
        const upload = { attachment, blob: pdf };
        const parameters = { bundle: { extra: extra(attachment) } };
        assert.deepStrictEqual(yield* resolveFunctionUploads(ir, "scan", parameters, [upload]), [
            { ...upload, target: document.value },
        ]);
        for (const invalid of [
            resolveFunctionUploads(ir, "scan", parameters, [upload, upload]),
            resolveFunctionUploads(ir, "scan", {}, [upload]),
            resolveFunctionUploads(
                ir,
                "scan",
                { bundle: { pages: [attachment], extra: extra(attachment) } },
                [upload]
            ),
        ]) {
            assert.strictEqual((yield* Effect.flip(invalid)).kind, "InvalidRequest");
        }
    })
);

it.effect("actions reject invalid upload references before dispatch", () =>
    Effect.gen(function* () {
        const actionIR = { ...ir, actionTypes: [{ ...ir.functions[0]! }] };
        const attachment = { id: "file" };
        const upload = { attachment, blob: photo };
        const parameters = { bundle: { pages: [attachment] } };
        assert.deepStrictEqual(yield* resolveActionUploads(actionIR, "scan", parameters, [upload]), [
            { ...upload, target: image.value },
        ]);
        for (const call of [
            resolveActionUploads(actionIR, "missing", parameters, [upload]),
            resolveActionUploads(actionIR, "scan", parameters, [upload, upload]),
            resolveActionUploads(actionIR, "scan", {}, [upload]),
        ]) {
            const error = yield* Effect.flip(call);
            assert.strictEqual(error.kind, "InvalidRequest");
            assert.strictEqual(error.actionOutcome, "not-committed");
        }
    })
);

it.effect("unknown-length uploads satisfy every position's size limits before the stream ends", () =>
    Effect.gen(function* () {
        const attachment = { id: "file" };
        const params = { bundle: { pages: [attachment], extra: extra(attachment) } };
        const receive = Effect.fnUntraced(function* (last: number) {
            const stream = Stream.make(new Uint8Array(2), new Uint8Array(last));
            const [upload] = yield* resolveFunctionUploads(ir, "scan", params, [
                { attachment, blob: { stream, type: "image/jpeg" } },
            ]);
            return yield* Stream.runDrain(byteSource(upload!.blob).stream);
        });
        yield* receive(1);
        yield* receive(2);
        for (const last of [0, 3]) {
            const failure = yield* Effect.flip(receive(last));
            assert.instanceOf(failure, BackendError);
            assert.strictEqual(failure.kind, "InvalidRequest");
        }
    })
);
