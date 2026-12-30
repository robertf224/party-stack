import { Schema } from "effect";
import type { EgressMessage } from "@party-stack/ontology-spec";

// The executor port is a string protocol. Keep arbitrary binary frames
// unambiguous with respect to text, including the empty string.
export const frame = Schema.Union([Schema.String, Schema.Struct({ binary: Schema.Uint8ArrayFromBase64 })]);
const encode = Schema.encodeSync(frame);
export const encodeFrame = (value: EgressMessage) =>
    encode(typeof value === "string" ? value : { binary: value });
export const decodeFrame = (value: typeof frame.Type): EgressMessage =>
    typeof value === "string" ? value : value.binary;
