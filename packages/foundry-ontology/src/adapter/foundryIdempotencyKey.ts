import { Schema } from "effect";

const isUuid = Schema.is(Schema.String.check(Schema.isUUID()));

/**
 * Foundry's `idempotencyKey` for an action request: its ID when that is a UUID, as Foundry asks,
 * and otherwise a UUID derived from it, so every attempt of one request sends the same key.
 */
export async function foundryIdempotencyKey(id: string): Promise<string> {
    if (isUuid(id)) return id.toLowerCase();
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(id)));
    // An RFC 9562 version 8 (custom) UUID from the first 16 bytes of the digest.
    digest[6] = (digest[6]! & 0x0f) | 0x80;
    digest[8] = (digest[8]! & 0x3f) | 0x80;
    const hex = Array.from(digest.subarray(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
