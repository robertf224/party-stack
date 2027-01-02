import { inflateSync, strToU8, zipSync } from "fflate";
import { checkWebFiles, links, validWebPath, webDigest, webLimits, type WebFile } from "./release.js";

export interface WebDocument {
    readonly html: string;
    readonly script?: string;
    readonly styles?: string;
}
export function insert(html: string, markup: string) {
    const end = html.toLowerCase().lastIndexOf("</body>");
    return end < 0 ? html + markup : html.slice(0, end) + markup + html.slice(end);
}
/** Create a conventional ZIP with relative URLs. A fixed local DOS timestamp
 * makes repeat builds independent of wall time and time zone. */
export function packageWebApp({ html, script, styles }: WebDocument) {
    const tags = (styles === undefined ? "" : links.css) + (script === undefined ? "" : links.script);
    const files = {
        "index.html": strToU8(insert(html, tags)),
        ...(script !== undefined && { "app.js": strToU8(script) }),
        ...(styles !== undefined && { "app.css": strToU8(styles) }),
    };
    if (Object.values(files).reduce((size, file) => size + file.length, 0) > webLimits.bytes)
        throw new Error("App exceeds the size limit.");
    return zipSync(files, { mtime: new Date(1980, 0, 1), level: 6 });
}

const crcTable = Uint32Array.from({ length: 256 }, (_, i) => {
    let crc = i;
    for (let j = 0; j < 8; j++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    return crc;
});
function checksum(bytes: Uint8Array) {
    let crc = -1;
    for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255]!;
    return (crc ^ -1) >>> 0;
}

export interface PublishedFile extends WebFile {
    readonly body: Blob;
}

/** Read ordinary, single-disk ZIP32 archives. Validate central and local
 * records before inflating anything. No path reaches the filesystem.
 * Limit both declared and actual decoded lengths, including stored members. */
export async function unpackWebApp(archive: Blob): Promise<PublishedFile[]> {
    const invalid = () => new Error("Invalid web app archive.");
    if (archive.size < 22 || archive.size > webLimits.bytes + 65536) throw invalid();
    const bytes = new Uint8Array(await archive.arrayBuffer());
    const view = new DataView(bytes.buffer);
    const u16 = (p: number) => view.getUint16(p, true);
    const u32 = (p: number) => view.getUint32(p, true);
    // No archive comment, split archives, alternate path encodings, encryption
    // or ZIP64. A bounded end record removes the need to search for signatures.
    const end = bytes.length - 22;
    const count = u16(end + 10);
    const directory = u32(end + 16);
    if (
        u32(end) !== 0x06054b50 ||
        u32(end + 4) !== 0 ||
        u16(end + 20) !== 0 ||
        u16(end + 8) !== count ||
        directory + u32(end + 12) !== end ||
        !count ||
        count > webLimits.files
    )
        throw invalid();
    let cursor = directory;
    let total = 0;
    const paths = new Set<string>();
    const members = [];
    const decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    for (let index = 0; index < count; index++) {
        const h = cursor;
        if (h + 46 > end || u32(h) !== 0x02014b50) throw invalid();
        const start = u32(h + 42);
        const flags = u16(h + 8);
        const method = u16(h + 10);
        const size = u32(h + 24);
        const compressed = u32(h + 20);
        const crc = u32(h + 16);
        const length = u16(h + 28);
        cursor = h + 46 + length + u16(h + 30) + u16(h + 32);
        const mode = u16(h + 40) & 0xf000;
        if (
            cursor > end ||
            length > 512 ||
            (flags & ~0x806) !== 0 ||
            (method !== 0 && method !== 8) ||
            (method === 0 && compressed !== size) ||
            (mode !== 0 && mode !== 0x8000) ||
            u16(h + 34) !== 0 ||
            start + 30 > directory ||
            u32(start) !== 0x04034b50 ||
            u16(start + 6) !== flags ||
            u16(start + 8) !== method ||
            u32(start + 14) !== crc ||
            u32(start + 18) !== compressed ||
            u32(start + 22) !== size ||
            u16(start + 26) !== length
        )
            throw invalid();
        const offset = start + 30 + length + u16(start + 28);
        const path = decode.decode(bytes.subarray(h + 46, h + 46 + length));
        total += size;
        if (
            total > webLimits.bytes ||
            offset + compressed > directory ||
            !validWebPath(path) ||
            paths.has(path) ||
            path !== decode.decode(bytes.subarray(start + 30, start + 30 + length))
        )
            throw invalid();
        paths.add(path);
        members.push({ start, offset, compressed, size, method, crc, path });
    }
    if (cursor !== end || !paths.has("index.html")) throw invalid();
    let position = 0;
    const results: PublishedFile[] = [];
    for (const { start, offset, compressed, size, method, crc, path } of members.sort(
        (a, b) => a.start - b.start
    )) {
        if (start !== position) throw invalid();
        position = offset + compressed;
        const input = bytes.subarray(offset, position);
        // The extra byte distinguishes a stream longer than its claimed size
        // from an exactly-full output buffer.
        const data = method === 0 ? input : inflateSync(input, { out: new Uint8Array(size + 1) });
        if (data.length !== size || checksum(data) !== crc) throw invalid();
        const raw = new Uint8Array(data).buffer;
        results.push({ path, size, sha256: await webDigest(raw), body: new Blob([raw]) });
    }
    if (position !== directory) throw invalid();
    checkWebFiles(results);
    return results.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}
