import { verifiedFile, webDigest } from "@party-stack/web-apps/release";
import { expect, test } from "vite-plus/test";
import { contentHashes, indexFiles } from "./parts";

test("repeated regions are stored once and still participate in whole-file verification", async () => {
    const data = new Uint8Array(2 * 1024 * 1024 + 777);
    data[data.length - 1] = 1;
    const body = new Blob([data]);
    const sha256 = await webDigest(data.buffer);
    const { files, bodies } = await indexFiles([{ body, sha256, path: "app.js", size: body.size }]);
    const file = files[0]!;
    const order = contentHashes(file);
    expect(order.length).toBeGreaterThan(bodies.size);
    const pieces = order.map((id) => bodies.get(id)!);
    await expect(verifiedFile(file, new Blob(pieces))).resolves.toHaveProperty("size", data.length);
    await expect(verifiedFile(file, new Blob(pieces.reverse()))).rejects.toThrow("checksum");
    expect(() => contentHashes({ ...file, chunks: [] })).toThrow();
    expect(() => contentHashes({ ...file, chunks: [sha256, "../data"] })).toThrow();
    expect(() => contentHashes({ ...file, size: 3, chunks: [sha256, sha256, sha256] })).toThrow();
});
