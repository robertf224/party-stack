import { expect, it } from "@effect/vitest";
import { encode } from "cborg";
import { describeConformance } from "./testing/conformance.js";
import { endpoint, makeServer, memoryTarget } from "./testing/harness.js";
import type { Schema } from "effect";

describeConformance("in-memory server", memoryTarget);

const storeRequest = async (url: string, authorization: string) => {
    const boundary = "b";
    const metadata = encode({
        key: Uint8Array.of(1),
        secondary_key: Uint8Array.of(2),
        value: Uint8Array.of(3),
    });
    const body = new Blob([
        `--${boundary}\r\nContent-Disposition: form-data; name="metadata"\r\nContent-Type: application/cbor\r\n\r\n`,
        metadata,
        `\r\n--${boundary}--\r\n`,
    ]);
    return new Request(`${url}/store`, {
        method: "POST",
        body,
        headers: { "content-type": `multipart/form-data; boundary=${boundary}`, authorization },
    });
};

it("public projects take stores only from public repositories", async () => {
    const server = await makeServer();
    const url = endpoint("public");
    const fromPrivate = await server.fetch(
        await storeRequest(url, `Bearer ${await server.issuer.sign(url)}`)
    );
    expect(fromPrivate.status).toBe(403);
    const fromPublic = await server.fetch(
        await storeRequest(
            url,
            `Bearer ${await server.issuer.sign(url, { repository_visibility: "public" })}`
        )
    );
    expect(fromPublic.status).toBe(200);
    // Public projects need no read credentials.
    const read = await server.fetch(
        new Request(`${url}/fetch`, {
            method: "POST",
            body: encode({ key: Uint8Array.of(1), secondary_key: Uint8Array.of(2) }),
        })
    );
    expect(read.status).toBe(200);
});

it("stores accept only trusted events on the configured refs", async () => {
    const server = await makeServer();
    const url = endpoint("private");
    const status = async (claims: Record<string, Schema.Json>, audience = url) =>
        (
            await server.fetch(
                new Request(await storeRequest(url, `Bearer ${await server.issuer.sign(audience, claims)}`), {
                    headers: {
                        ...Object.fromEntries((await storeRequest(url, "")).headers),
                        authorization: `Bearer ${await server.issuer.sign(audience, claims)}`,
                        "x-cache-token": "read-token",
                    },
                })
            )
        ).status;
    expect(await status({})).toBe(200);
    expect(await status({ event_name: "workflow_dispatch" })).toBe(200);
    expect(await status({ ref: "refs/heads/feature" })).toBe(403);
    expect(await status({ event_name: "pull_request", ref: "refs/pull/1/merge", base_ref: "main" })).toBe(
        403
    );
    expect(await status({ repository_owner_id: "3" })).toBe(403);
    expect(await status({}, endpoint("other"))).toBe(401);
    expect(await status({ exp: Math.floor(Date.now() / 1000) - 3600 })).toBe(401);
});

it("accepts the next read token while rotating", async () => {
    const server = await makeServer();
    const response = await server.fetch(
        new Request(`${endpoint("private")}/fetch`, {
            method: "POST",
            headers: { "x-cache-token": "next-token" },
            body: encode({ key: Uint8Array.of(1), secondary_key: Uint8Array.of(2) }),
        })
    );
    expect(response.status).toBe(404);
});

it("keeps large values in object storage and small ones inline", async () => {
    const server = await makeServer();
    const url = endpoint("private");
    const headers = async () => ({
        "x-cache-token": "read-token",
        authorization: `Bearer ${await server.issuer.sign(url)}`,
    });
    const store = async (key: number, value: Uint8Array) => {
        const boundary = "b";
        const metadata = encode({ key: Uint8Array.of(key), secondary_key: Uint8Array.of(key), value });
        const response = await server.fetch(
            new Request(`${url}/store`, {
                method: "POST",
                body: new Blob([
                    `--${boundary}\r\nContent-Disposition: form-data; name="metadata"\r\nContent-Type: application/cbor\r\n\r\n`,
                    metadata,
                    `\r\n--${boundary}--\r\n`,
                ]),
                headers: {
                    "content-type": `multipart/form-data; boundary=${boundary}`,
                    ...(await headers()),
                },
            })
        );
        expect(response.status).toBe(200);
    };
    await store(1, new Uint8Array(1024));
    expect([...server.storage.objects.keys()]).toEqual([]);
    const large = Uint8Array.from({ length: 300 * 1024 }, (_, i) => i % 251);
    await store(2, large);
    expect([...server.storage.objects.keys()]).toEqual([expect.stringMatching(/^private\/values\//)]);
    const response = await server.fetch(
        new Request(`${url}/fetch`, {
            method: "POST",
            headers: { "x-cache-token": "read-token" },
            body: encode({ key: Uint8Array.of(2), secondary_key: Uint8Array.of(2) }),
        })
    );
    expect(response.status).toBe(200);
});
