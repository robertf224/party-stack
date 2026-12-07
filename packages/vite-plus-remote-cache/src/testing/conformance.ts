import { describe, expect, it } from "@effect/vitest";
import { decode, encode } from "cborg";

/*
 * A black-box suite for the Vite+ remote cache protocol: it talks to a server only over
 * HTTP, so it runs against any implementation. Request shapes follow the Vite+ client
 * (crates/vt_remote_cache in voidzero-dev/vite-task); behavior follows the reference
 * server's RFCs 0001 and 0003. The CBOR encoding fixtures come from the reference server
 * (MIT, voidzero-dev/vite-plus-remote-cache-cloudflare).
 */

export interface ConformanceTarget {
    readonly fetch: (request: Request) => Promise<Response>;
    /** The project endpoint, such as `https://cache.example.com/projects/app`. */
    readonly endpoint: string;
    /** Headers that authorize reads, for a private project. */
    readonly readHeaders: Readonly<Record<string, string>>;
    /** Headers that authorize a store, read headers included. */
    readonly storeHeaders: () => Promise<Record<string, string>>;
    /** Store headers whose valid token the project's policy rejects. */
    readonly forbiddenStoreHeaders?: () => Promise<Record<string, string>>;
    /** Another project on the same server that `readHeaders` and `storeHeaders` also cover. */
    readonly otherEndpoint?: string;
    readonly entriesPerKey: number;
    readonly limits: { readonly key: number; readonly fetch: number; readonly blob: number };
}

const text = (value: string) => new TextEncoder().encode(value);
const randomKey = () => crypto.getRandomValues(new Uint8Array(16));
const hex = (value: string): Uint8Array<ArrayBuffer> =>
    Uint8Array.from(value.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
const bytesOf = (value: Uint8Array) => Array.from(value);
const asBody = (value: Uint8Array) => new Uint8Array(value);

type Part = { readonly name: string; readonly contentType: string; readonly data: Uint8Array };

const multipart = (parts: ReadonlyArray<Part>, options: { readonly truncate?: boolean } = {}) => {
    const boundary = `conformance-${crypto.randomUUID()}`;
    const chunks: Uint8Array[] = [];
    for (const part of parts)
        chunks.push(
            text(
                `--${boundary}\r\nContent-Disposition: form-data; name="${part.name}"\r\nContent-Type: ${part.contentType}\r\n\r\n`
            ),
            part.data,
            text("\r\n")
        );
    if (!options.truncate) chunks.push(text(`--${boundary}--\r\n`));
    const body = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.length, 0));
    let offset = 0;
    for (const chunk of chunks) {
        body.set(chunk, offset);
        offset += chunk.length;
    }
    return { body, contentType: `multipart/form-data; boundary=${boundary}` };
};

const metadataPart = (key: Uint8Array, secondaryKey: Uint8Array, value: Uint8Array): Part => ({
    name: "metadata",
    contentType: "application/cbor",
    data: encode({ key, secondary_key: secondaryKey, value }),
});
const blobPart = (blob: Uint8Array): Part => ({
    name: "blob",
    contentType: "application/octet-stream",
    data: blob,
});

export const describeConformance = (name: string, makeTarget: () => Promise<ConformanceTarget>) =>
    describe(`${name}`, () => {
        let target: ConformanceTarget;

        const send = (path: string, init: RequestInit & { readonly endpoint?: string } = {}) =>
            target.fetch(
                new Request(`${init.endpoint ?? target.endpoint}${path}`, {
                    ...init,
                    headers: { ...target.readHeaders, ...(init.headers as Record<string, string>) },
                })
            );
        const fetchRaw = (
            body: Uint8Array,
            init: { headers?: Record<string, string>; endpoint?: string } = {}
        ) =>
            send("/fetch", {
                method: "POST",
                body: asBody(body),
                endpoint: init.endpoint,
                headers: { "content-type": "application/cbor", ...init.headers },
            });
        const fetchKeys = (key: Uint8Array, secondaryKey: Uint8Array, endpoint?: string) =>
            fetchRaw(encode({ key, secondary_key: secondaryKey }), { endpoint });
        const fetched = async (key: Uint8Array, secondaryKey: Uint8Array) => {
            const response = await fetchKeys(key, secondaryKey);
            expect(response.status).toBe(200);
            expect(response.headers.get("content-type")).toBe("application/cbor");
            return decode(new Uint8Array(await response.arrayBuffer())) as
                | { kind: "exact"; entries: Array<{ value: Uint8Array; blob_id: string | null }> }
                | { kind: "fallback"; key: Uint8Array };
        };
        const storeRaw = async (
            parts: ReadonlyArray<Part>,
            options: { truncate?: boolean; headers?: Record<string, string>; endpoint?: string } = {}
        ) => {
            const { body, contentType } = multipart(parts, options);
            return send("/store", {
                method: "POST",
                body,
                endpoint: options.endpoint,
                headers: {
                    "content-type": contentType,
                    ...(options.headers ?? (await target.storeHeaders())),
                },
            });
        };
        const store = async (
            key: Uint8Array,
            secondaryKey: Uint8Array,
            value: Uint8Array,
            blob?: Uint8Array,
            options: { blobFirst?: boolean; endpoint?: string } = {}
        ) => {
            const parts = [metadataPart(key, secondaryKey, value), ...(blob ? [blobPart(blob)] : [])];
            const response = await storeRaw(options.blobFirst ? parts.reverse() : parts, {
                endpoint: options.endpoint,
            });
            expect(response.status).toBe(200);
            const stored = decode(new Uint8Array(await response.arrayBuffer())) as { blob_id: string | null };
            expect(Object.keys(stored)).toEqual(["blob_id"]);
            return stored.blob_id;
        };
        const download = (blobId: string, endpoint?: string) => send(`/blob/${blobId}`, { endpoint });

        it("misses with 404 when no key matches", async () => {
            target = await makeTarget();
            expect((await fetchKeys(randomKey(), randomKey())).status).toBe(404);
        });

        it("stores an entry without a blob and fetches it exactly", async () => {
            target = await makeTarget();
            const [key, secondaryKey] = [randomKey(), randomKey()];
            expect(await store(key, secondaryKey, text("value"))).toBeNull();
            expect(await fetched(key, secondaryKey)).toEqual({
                kind: "exact",
                entries: [{ value: text("value"), blob_id: null }],
            });
        });

        it("stores a blob and downloads it by the ID the store and fetch return", async () => {
            target = await makeTarget();
            const key = randomKey();
            const blob = Uint8Array.from({ length: 70_000 }, (_, i) => (i * 7) % 256);
            const blobId = await store(key, randomKey(), text("with blob"), blob);
            expect(typeof blobId).toBe("string");
            const result = await fetched(key, randomKey());
            expect(result).toEqual({
                kind: "exact",
                entries: [{ value: text("with blob"), blob_id: blobId }],
            });
            const response = await download(blobId!);
            expect(response.status).toBe(200);
            expect(response.headers.get("content-type")).toBe("application/octet-stream");
            expect(bytesOf(new Uint8Array(await response.arrayBuffer()))).toEqual(bytesOf(blob));
        });

        it("gives a present empty blob an ID whose download is empty", async () => {
            target = await makeTarget();
            const blobId = await store(randomKey(), randomKey(), text("empty blob"), new Uint8Array());
            expect(blobId).not.toBeNull();
            const response = await download(blobId!);
            expect(response.status).toBe(200);
            expect((await response.arrayBuffer()).byteLength).toBe(0);
        });

        it("accepts the blob part before the metadata part", async () => {
            target = await makeTarget();
            const key = randomKey();
            const blobId = await store(key, randomKey(), text("blob first"), text("blob"), {
                blobFirst: true,
            });
            expect(await fetched(key, randomKey())).toEqual({
                kind: "exact",
                entries: [{ value: text("blob first"), blob_id: blobId }],
            });
        });

        it("falls back to the key a secondary key was last stored with", async () => {
            target = await makeTarget();
            const [a, b, c, s, t] = [randomKey(), randomKey(), randomKey(), randomKey(), randomKey()];
            await store(a, s, text("A"));
            await store(b, s, text("B"));
            expect(await fetched(a, s)).toEqual({
                kind: "exact",
                entries: [{ value: text("A"), blob_id: null }],
            });
            expect(await fetched(c, s)).toEqual({ kind: "fallback", key: b });
            // Storing A under another secondary key leaves S pointing at B.
            await store(a, t, text("A2"));
            expect(await fetched(c, s)).toEqual({ kind: "fallback", key: b });
            expect(await fetched(c, t)).toEqual({ kind: "fallback", key: a });
            expect((await fetchKeys(c, randomKey())).status).toBe(404);
        });

        it("keeps a key's newest entries, newest first", async () => {
            target = await makeTarget();
            const key = randomKey();
            const count = target.entriesPerKey + 2;
            for (let i = 0; i < count; i++) await store(key, randomKey(), text(`v${i}`));
            const result = await fetched(key, randomKey());
            expect(result.kind).toBe("exact");
            const values =
                result.kind === "exact"
                    ? result.entries.map((entry) => new TextDecoder().decode(entry.value))
                    : [];
            expect(values).toEqual(
                Array.from({ length: target.entriesPerKey }, (_, i) => `v${count - 1 - i}`)
            );
        });

        it("accepts any valid CBOR encoding of a fetch request", async () => {
            target = await makeTarget();
            // Each fixture asks for the empty key with secondary key 00 ff.
            await store(new Uint8Array(), Uint8Array.of(0, 255), text("fixture"));
            for (const fixture of [
                "a2636b6579406d7365636f6e646172795f6b65794200ff",
                "bf636b65795f40ff6d7365636f6e646172795f6b65795f410041ffffff",
                "b80278036b657958006d7365636f6e646172795f6b65795a0000000200ff",
            ])
                expect((await fetchRaw(hex(fixture))).status, fixture).toBe(200);
        });

        it("rejects malformed fetch requests with 400", async () => {
            target = await makeTarget();
            const key = randomKey();
            for (const body of [
                text("not cbor"),
                encode([key, key]),
                encode({ key }),
                encode({ key, secondary_key: key, extra: key }),
                encode({ key: "text", secondary_key: key }),
                Uint8Array.of(...encode({ key, secondary_key: key }), 0),
                // A map with a repeated field.
                Uint8Array.of(0xa2, ...encode("key"), ...encode(key), ...encode("key"), ...encode(key)),
            ])
                expect((await fetchRaw(body)).status).toBe(400);
        });

        it("rejects oversized keys and fetch bodies with 413", async () => {
            target = await makeTarget();
            expect((await fetchKeys(new Uint8Array(target.limits.key + 1), randomKey())).status).toBe(413);
            expect((await fetchRaw(new Uint8Array(target.limits.fetch + 1))).status).toBe(413);
        });

        it("rejects malformed stores with 400 and keeps the existing entries", async () => {
            target = await makeTarget();
            const [key, secondaryKey] = [randomKey(), randomKey()];
            await store(key, secondaryKey, text("kept"));
            const metadata = metadataPart(key, secondaryKey, text("replaced"));
            const cases: Array<[string, ReadonlyArray<Part>, { truncate?: boolean }?]> = [
                ["no metadata", [blobPart(text("blob"))]],
                ["repeated metadata", [metadata, metadata]],
                ["repeated blob", [metadata, blobPart(text("a")), blobPart(text("b"))]],
                ["unknown part", [metadata, { name: "extra", contentType: "text/plain", data: text("x") }]],
                ["invalid metadata", [{ ...metadata, data: text("not cbor") }]],
                ["truncated body", [metadata, blobPart(text("blob"))], { truncate: true }],
            ];
            for (const [name, parts, options] of cases)
                expect((await storeRaw(parts, options)).status, name).toBe(400);
            const notMultipart = await send("/store", {
                method: "POST",
                body: encode({ key, secondary_key: secondaryKey, value: text("x") }),
                headers: { "content-type": "application/cbor", ...(await target.storeHeaders()) },
            });
            expect(notMultipart.status).toBe(400);
            expect(await fetched(key, secondaryKey)).toEqual({
                kind: "exact",
                entries: [{ value: text("kept"), blob_id: null }],
            });
        });

        it("rejects an oversized blob with 413", async () => {
            target = await makeTarget();
            const key = randomKey();
            const response = await storeRaw([
                metadataPart(key, randomKey(), text("too big")),
                blobPart(new Uint8Array(target.limits.blob + 1)),
            ]);
            expect(response.status).toBe(413);
            expect((await fetchKeys(key, randomKey())).status).toBe(404);
        });

        it("answers unknown blobs, routes and methods with 404", async () => {
            target = await makeTarget();
            expect((await download(crypto.randomUUID())).status).toBe(404);
            expect((await download("not-an-id")).status).toBe(404);
            expect((await send("/fetch", { method: "GET" })).status).toBe(404);
            expect((await send(`/blob/${crypto.randomUUID()}`, { method: "POST" })).status).toBe(404);
            expect((await send("/unknown", { method: "POST" })).status).toBe(404);
            expect(
                (
                    await send("/fetch?x=1", {
                        method: "POST",
                        body: encode({ key: randomKey(), secondary_key: randomKey() }),
                    })
                ).status
            ).toBe(404);
        });

        it("requires a valid OIDC token to store", async () => {
            target = await makeTarget();
            const parts = [metadataPart(randomKey(), randomKey(), text("x"))];
            expect((await storeRaw(parts, { headers: {} })).status).toBe(401);
            expect((await storeRaw(parts, { headers: { authorization: "Bearer a.b.c" } })).status).toBe(401);
        });

        it("refuses valid tokens that the project's policy doesn't allow", async (context) => {
            target = await makeTarget();
            const forbidden = target.forbiddenStoreHeaders;
            if (!forbidden) return context.skip();
            const parts = [metadataPart(randomKey(), randomKey(), text("x"))];
            expect((await storeRaw(parts, { headers: await forbidden() })).status).toBe(403);
        });

        it("keeps projects apart", async (context) => {
            target = await makeTarget();
            if (!target.otherEndpoint) return context.skip();
            const key = randomKey();
            const blobId = await store(key, randomKey(), text("mine"), text("blob"));
            expect((await fetchKeys(key, randomKey(), target.otherEndpoint)).status).toBe(404);
            expect((await download(blobId!, target.otherEndpoint)).status).toBe(404);
        });

        it("requires read credentials on a private project", async (context) => {
            target = await makeTarget();
            if (Object.keys(target.readHeaders).length === 0) return context.skip();
            const key = randomKey();
            const blobId = await store(key, randomKey(), text("private"), text("blob"));
            const anonymous = (path: string, init: RequestInit = {}) =>
                target.fetch(new Request(`${target.endpoint}${path}`, init));
            const fetchBody = encode({ key, secondary_key: randomKey() });
            expect((await anonymous("/fetch", { method: "POST", body: fetchBody })).status).toBe(401);
            expect((await anonymous(`/blob/${blobId}`)).status).toBe(401);
            const wrongToken = Object.fromEntries(
                Object.keys(target.readHeaders).map((name) => [name, "wrong"])
            );
            expect(
                (await anonymous("/fetch", { method: "POST", body: fetchBody, headers: wrongToken })).status
            ).toBe(401);
        });
    });
