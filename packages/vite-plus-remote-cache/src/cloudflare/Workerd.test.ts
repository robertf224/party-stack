import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "@effect/vitest";
import { encode } from "cborg";
import { build } from "esbuild";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { GITHUB_ISSUER, GITHUB_JWKS } from "../Access.js";
import { describeConformance } from "../testing/conformance.js";
import { WORKER_LIMITS } from "../testing/workerLimits.js";

/* The conformance suite against the Cloudflare storage, in workerd with local R2 and SQLite Durable Objects. */

const ORIGIN = "https://cache.test";
let miniflare: Miniflare;
let sign: (audience: string) => Promise<string>;

beforeAll(async () => {
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const jwks = JSON.stringify({ keys: [{ ...(await exportJWK(publicKey)), kid: "test", alg: "RS256" }] });
    sign = (audience) => {
        const now = Math.floor(Date.now() / 1000);
        return new SignJWT({
            repository_id: "1001",
            repository_owner_id: "2002",
            repository_visibility: "private",
            ref: "refs/heads/main",
            event_name: "push",
        })
            .setProtectedHeader({ alg: "RS256", kid: "test" })
            .setIssuer(GITHUB_ISSUER)
            .setAudience(audience)
            .setIssuedAt(now)
            .setExpirationTime(now + 300)
            .sign(privateKey);
    };
    const bundle = await build({
        entryPoints: [fileURLToPath(new URL("../testing/worker.ts", import.meta.url))],
        bundle: true,
        write: false,
        format: "esm",
        platform: "browser",
        conditions: ["workerd", "worker", "browser"],
        external: ["cloudflare:*", "node:*"],
        target: "es2022",
    });
    miniflare = new Miniflare(
        convertV4MiniflareOptions({
            unsafeDevRegistryPath: "",
            unsafeRegisterWorker: false,
            modules: true,
            script: bundle.outputFiles[0]!.text,
            compatibilityDate: "2026-09-11",
            compatibilityFlags: ["nodejs_compat"],
            durableObjects: { INDEX: { className: "IndexObject", useSQLite: true } },
            r2Buckets: ["OBJECTS"],
            outboundService: async (request: Request) => {
                if (request.url !== GITHUB_JWKS)
                    throw new Error(`Unexpected outbound request: ${request.url}`);
                return new Response(jwks, { headers: { "content-type": "application/json" } });
            },
        })
    );
    await miniflare.ready;
}, 60_000);

afterAll(() => miniflare?.dispose());

const dispatch = async (request: Request): Promise<Response> => {
    const body = request.method === "GET" ? undefined : new Uint8Array(await request.arrayBuffer());
    const response = await miniflare.dispatchFetch(request.url, {
        method: request.method,
        headers: Object.fromEntries(request.headers),
        body,
    });
    return new Response(response.status === 204 ? null : await response.arrayBuffer(), {
        status: response.status,
        headers: Object.fromEntries(response.headers),
    });
};

const endpoint = (name: string) => `${ORIGIN}/projects/${name}`;

describeConformance("Cloudflare storage in workerd", async () => ({
    fetch: dispatch,
    endpoint: endpoint("private"),
    otherEndpoint: endpoint("other"),
    readHeaders: { "x-cache-token": "read-token" },
    storeHeaders: async () => ({
        "x-cache-token": "read-token",
        authorization: `Bearer ${await sign(endpoint("private"))}`,
    }),
    entriesPerKey: 3,
    limits: WORKER_LIMITS,
}));

it("streams a blob larger than one R2 part through a multipart upload", async () => {
    const blob = Uint8Array.from({ length: 11 * 1024 * 1024 + 123 }, (_, i) => (i * 31) % 256);
    const boundary = "multipart-test";
    const metadata = encode({
        key: Uint8Array.of(9),
        secondary_key: Uint8Array.of(9),
        value: Uint8Array.of(1),
    });
    const body = new Blob([
        `--${boundary}\r\nContent-Disposition: form-data; name="metadata"\r\nContent-Type: application/cbor\r\n\r\n`,
        metadata,
        `\r\n--${boundary}\r\nContent-Disposition: form-data; name="blob"\r\nContent-Type: application/octet-stream\r\n\r\n`,
        blob,
        `\r\n--${boundary}--\r\n`,
    ]);
    const stored = await dispatch(
        new Request(`${endpoint("private")}/store`, {
            method: "POST",
            body,
            headers: {
                "content-type": `multipart/form-data; boundary=${boundary}`,
                "x-cache-token": "read-token",
                authorization: `Bearer ${await sign(endpoint("private"))}`,
            },
        })
    );
    expect(stored.status).toBe(200);
    const { blob_id } = (await import("cborg")).decode(new Uint8Array(await stored.arrayBuffer())) as {
        blob_id: string;
    };
    const downloaded = await dispatch(
        new Request(`${endpoint("private")}/blob/${blob_id}`, { headers: { "x-cache-token": "read-token" } })
    );
    expect(downloaded.status).toBe(200);
    const bytes = new Uint8Array(await downloaded.arrayBuffer());
    expect(bytes.length).toBe(blob.length);
    expect(bytes.every((byte, i) => byte === blob[i])).toBe(true);
    // Collection runs and keeps live entries.
    const namespace = (await miniflare.getDurableObjectNamespace("INDEX")) as unknown as {
        idFromName(name: string): unknown;
        get(id: unknown): { collectNow(): Promise<void> };
    };
    await namespace.get(namespace.idFromName("private")).collectNow();
    expect(
        (
            await dispatch(
                new Request(`${endpoint("private")}/blob/${blob_id}`, {
                    headers: { "x-cache-token": "read-token" },
                })
            )
        ).status
    ).toBe(200);
}, 60_000);
