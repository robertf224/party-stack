import { expect, test } from "vite-plus/test";
import { foundryIdempotencyKey } from "./foundryIdempotencyKey.js";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test("a UUID request ID is the key", async () => {
    expect(await foundryIdempotencyKey("0B6F2F4E-9C1D-4F5A-8E2B-3D7C6A1F0E9D")).toBe(
        "0b6f2f4e-9c1d-4f5a-8e2b-3d7c6a1f0e9d"
    );
});

test("another request ID becomes the same UUID on every attempt", async () => {
    const key = await foundryIdempotencyKey("transaction:1:completeTask");
    expect(key).toMatch(uuid);
    expect(await foundryIdempotencyKey("transaction:1:completeTask")).toBe(key);
    expect(await foundryIdempotencyKey("transaction:2:completeTask")).not.toBe(key);
});
