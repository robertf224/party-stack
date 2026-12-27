export const channel = "party-stack/web-app/1";
export const meta = "party-stack-web-app";

export function path(value: unknown): value is string {
    return (
        typeof value === "string" &&
        value.startsWith("/") &&
        !value.startsWith("//") &&
        !/[\\\p{Cc}]/u.test(value) &&
        value.length <= 4096
    );
}
export function title(value: unknown): value is string {
    return (
        typeof value === "string" && value.trim().length > 0 && !/\p{Cc}/u.test(value) && value.length <= 160
    );
}
export function timeout(ms = 15_000) {
    if (!Number.isSafeInteger(ms) || ms < 1 || ms > 2_147_483_647)
        throw new Error("Invalid app startup timeout.");
    return ms;
}

/** Shell-authored preamble must precede all bytes in the downloaded app. */
export function frameDocument(html: string, nonce: string) {
    if (!/^[a-f0-9-]{32,36}$/u.test(nonce)) throw new Error("Invalid frame nonce.");
    const policy =
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'";
    return (
        '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="' +
        policy +
        '"><meta name="' +
        meta +
        '" content="' +
        nonce +
        '">' +
        html
    );
}

export function handshake(event: MessageEvent, source: Window | null, nonce: string) {
    return (
        source !== null &&
        event.source === source &&
        event.origin === "null" &&
        event.data?.type === channel &&
        event.data.nonce === nonce &&
        event.ports.length === 2
    );
}
