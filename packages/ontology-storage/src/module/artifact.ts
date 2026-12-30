import { Result, Schema } from "effect";
import * as Base64 from "effect/encoding/Base64";
import { digestBytesSync } from "../blobs/bytes.js";
import { encodeValue } from "../storage/values.js";
import type { JavaScriptArtifact } from "@party-stack/ontology-spec";

export const artifactSchema = Schema.Union([
    Schema.NonEmptyString,
    Schema.Struct({ source: Schema.NonEmptyString, wasm: Schema.Array(Schema.NonEmptyString) }),
]);

const header = [0, 97, 115, 109, 1, 0, 0, 0];
function decodeLibrary(encoded: string) {
    const read = Base64.decode(encoded);
    if (
        Result.isFailure(read) ||
        !header.every((byte, index) => read.success[index] === byte) ||
        Base64.encode(read.success) !== encoded
    )
        throw new TypeError("Expected canonical WebAssembly module bytes.");
    return read.success;
}

/** Host-generated lexical names are derived from the bytes and never supplied
 * by a release. A library cannot select a host binding or a filesystem path. */
export function wasmLibrary(encoded: string) {
    const bytes = new Uint8Array(decodeLibrary(encoded));
    return { name: "wasm_" + digestBytesSync(bytes), bytes };
}

function sourceBytes(source: string) {
    const bytes = new TextEncoder().encode(source);
    if (!source.trim() || new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) !== source)
        throw new TypeError("Expected non-empty UTF-8 JavaScript source.");
    return bytes;
}

/** Text artifacts keep their existing IDs. Invalid UTF-8 prefix 0xff keeps
 * a binary bundle distinct from text that happens to encode the same object.
 * Validation of Wasm instructions stays with the platform's own compiler. */
export function contentId(artifact: JavaScriptArtifact) {
    if (typeof artifact === "string") return digestBytesSync(sourceBytes(artifact));
    sourceBytes(artifact.source);
    if (!artifact.wasm.length) throw new TypeError("Expected at least one WebAssembly library.");
    let last = "";
    for (const encoded of artifact.wasm) {
        if (last >= encoded) throw new TypeError("Expected distinct WebAssembly libraries in content order.");
        decodeLibrary(encoded);
        last = encoded;
    }
    const encoded = new TextEncoder().encode(encodeValue(artifact));
    const bytes = new Uint8Array(encoded.byteLength + 1);
    bytes[0] = 0xff;
    bytes.set(encoded, 1);
    return digestBytesSync(bytes);
}
