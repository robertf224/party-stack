import {
    validByteRange,
    type AttachmentReader,
    type ActionAttachments,
    type EffectAttachmentReader,
    type AttachmentRead,
    type AttachmentOpen,
    type AttachmentInfo,
    type ByteInput,
    type ReadableByteInput,
} from "@party-stack/ontology-spec";
import { Effect, Schema, Stream, type Scope } from "effect";
import { attachmentByteSource, collectByteBlob, readableByteSource } from "../blobs/bytes.js";
import type { attachment } from "@party-stack/ontology-spec/values";

const source = Schema.Struct({
    objectType: Schema.NonEmptyString,
    primaryKey: Schema.Union([Schema.String, Schema.Int]),
    property: Schema.NonEmptyString,
});
export const fileHandle = Schema.Struct({
    id: Schema.NonEmptyString,
    type: Schema.optional(Schema.String),
    source: Schema.optional(source),
});
const nonNegative = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const range = Schema.Struct({ offset: Schema.optional(nonNegative), length: Schema.optional(nonNegative) });
const select = Schema.Array(Schema.Literals(["type", "size", "name", "dimensions"]));
const info = {
    type: Schema.String,
    name: Schema.optional(Schema.String),
    size: Schema.optional(nonNegative),
};
export const attachmentReadCommand = Schema.Union([
    Schema.Struct({
        kind: Schema.Literal("attachment.open"),
        port: Schema.Int,
        file: fileHandle,
        range: Schema.optional(range),
    }),
    Schema.Struct({
        kind: Schema.Literal("attachment.metadata"),
        port: Schema.Int,
        file: fileHandle,
        select: Schema.optional(select),
    }),
]);
export const attachmentCreateCommand = Schema.Struct({ kind: Schema.Literal("attachment.create"), ...info });

const metaHeader = "x-ontology-file";
const decodeMeta = Schema.decodeUnknownSync(
    Schema.Struct({ ...info, totalSize: Schema.optional(nonNegative) })
);
/** The same port can carry an ordinary method result or a streaming body.
 * Keep the file name and sizes separate from the transport's HTTP headers. */
export function dispatchAttachment<E>(
    access: EffectAttachmentReader<E>,
    request: typeof attachmentReadCommand.Type
): Effect.Effect<AttachmentInfo | Response, E, Scope.Scope> {
    if (request.kind === "attachment.metadata")
        return access.metadata(request.file, { select: request.select });
    return Effect.gen(function* () {
        const { stream, type, size, totalSize, name } = yield* access.open(request.file, {
            range: request.range,
        });
        const body = yield* Stream.toReadableStreamEffect(stream, { strategy: { highWaterMark: 0 } });
        return new Response(body, {
            headers: { [metaHeader]: encodeURIComponent(JSON.stringify({ type, size, totalSize, name })) },
        });
    });
}
export function attachmentRequest(value: AttachmentRead, options?: AttachmentOpen) {
    if ("attachment" in value && options?.range !== undefined)
        throw new RangeError("A slice already specifies a range.");
    const file = "attachment" in value ? value.attachment : value;
    const range = "attachment" in value ? value.range : options?.range;
    if (range !== undefined && !validByteRange(range)) throw new RangeError("Invalid byte range.");
    return { file, range };
}
type Call = <A>(request: Record<string, unknown>, stream?: ReadableStream<Uint8Array>) => Promise<A>;
export function guestAttachments(call: Call, port: number): AttachmentReader {
    const open: AttachmentReader["open"] = async (file, options) => {
        const response = await call<Response>({
            kind: "attachment.open",
            port,
            ...attachmentRequest(file, options),
        });
        const header = response.headers.get(metaHeader);
        if (!response.body || !header) throw new Error("Invalid attachment response.");
        const { totalSize, ...metadata } = decodeMeta(JSON.parse(decodeURIComponent(header)));
        return { ...readableByteSource(response.body, metadata), totalSize };
    };
    return Object.freeze({
        metadata: (file, options) =>
            call({ kind: "attachment.metadata", port, file, select: options?.select }),
        open,
        blob: async (file, options) => Effect.runPromise(collectByteBlob(await open(file, options))),
    } satisfies AttachmentReader);
}
export function guestActionAttachments(call: Call): ActionAttachments {
    const create = async <T extends string>(
        input: (ByteInput | ReadableByteInput) & { readonly type?: T }
    ) => {
        const { stream, size, type, name } = attachmentByteSource(input);
        return call<attachment<T>>(
            { kind: "attachment.create", size, type, name },
            Stream.toReadableStream(stream, { strategy: { highWaterMark: 0 } })
        );
    };
    return Object.freeze({ ...guestAttachments(call, 0), create });
}
