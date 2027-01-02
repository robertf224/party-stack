import { webDigest, webFileType, type WebFile } from "@party-stack/web-apps/release";
import type { PublishedFile } from "@party-stack/web-apps/archive";

export interface CatalogFile extends WebFile {
    /** Ordered hashes. Repeated regions can use the same asset more than once. */
    readonly chunks?: readonly string[];
}

const min = 128 * 1024;
const max = 1024 * 1024;

export function contentHashes(file: CatalogFile): readonly string[] {
    if (!file.chunks) return [file.sha256];
    if (
        file.chunks.length < 2 ||
        file.chunks.length > Math.ceil(file.size / min) ||
        file.chunks.some((hash) => !/^[a-f0-9]{64}$/.test(hash))
    )
        throw new Error("Invalid asset sequence.");
    return file.chunks;
}

// Gear hashing chooses cut points by the preceding bytes. Inserting a line
// does not shift every later boundary. Only SHA-256 identifies content.
const gear = new Uint32Array(256);
let seed = 101;
for (let i = 0; i < gear.length; i++) {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    gear[i] = seed;
}

function* chunks(data: Uint8Array<ArrayBuffer>) {
    for (let offset = 0; offset < data.length;) {
        const limit = Math.min(data.length, offset + max);
        let i = Math.min(limit, offset + min);
        let hash = 0;
        while (i < limit) {
            hash = (hash << 1) + gear[data[i++]!]!;
            // A cut every 256 KiB on average after the minimum.
            if (hash >>> 14 === 0) break;
        }
        yield data.slice(offset, i);
        offset = i;
    }
}

export async function indexFiles(input: readonly PublishedFile[]) {
    const bodies = new Map<string, Blob>();
    const files: CatalogFile[] = [];
    for (const { path, size, sha256, body } of input) {
        if (size <= max) {
            files.push({ path, size, sha256 });
            bodies.set(sha256, body.slice(0, size, webFileType(path)));
            continue;
        }
        const hashes: string[] = [];
        for (const part of chunks(new Uint8Array(await body.arrayBuffer()))) {
            const hash = await webDigest(part.buffer);
            hashes.push(hash);
            bodies.set(hash, new Blob([part], { type: "application/octet-stream" }));
        }
        files.push({ path, size, sha256, chunks: hashes });
    }
    return { files, bodies };
}
