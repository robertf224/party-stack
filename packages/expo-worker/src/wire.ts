import { Base64 } from "js-base64";

const tag = "$ownedWorker";

export function encodeFrame(frame: unknown) {
    return JSON.stringify(frame, (_key, value: unknown) => {
        if (value instanceof Uint8Array || value instanceof ArrayBuffer) {
            const buffer = value instanceof ArrayBuffer;
            return {
                [tag]: [
                    buffer ? "buffer" : "bytes",
                    Base64.fromUint8Array(buffer ? new Uint8Array(value) : value),
                ],
            };
        }
        if (value && typeof value === "object" && Object.hasOwn(value, tag)) {
            return { [tag]: ["object", Object.entries(value)] };
        }
        return value;
    });
}

export function decodeFrame(payload: string): unknown {
    return JSON.parse(payload, (_key, value) => {
        if (!value || typeof value !== "object" || !Object.hasOwn(value, tag)) return value;
        const [kind, body] = value[tag];
        if (kind === "object") return Object.fromEntries(body);
        const bytes = Base64.toUint8Array(body);
        return kind === "buffer" ? bytes.buffer : bytes;
    });
}
