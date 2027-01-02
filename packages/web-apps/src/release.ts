/** Files are addressed by digest within one application. The owning ontology
 * controls who can read the manifest, retrieve a blob and change a release. */
export interface WebFile {
    readonly path: string;
    readonly size: number;
    readonly sha256: string;
}
export const webLimits = { files: 256, bytes: 16 * 1024 * 1024 } as const;

const types: Record<string, string> = {
    html: "text/html; charset=utf-8",
    js: "text/javascript; charset=utf-8",
    mjs: "text/javascript; charset=utf-8",
    css: "text/css; charset=utf-8",
    json: "application/json",
    wasm: "application/wasm",
    svg: "image/svg+xml",
    png: "image/png",
    webp: "image/webp",
    gif: "image/gif",
    ico: "image/x-icon",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    avif: "image/avif",
    woff: "font/woff",
    woff2: "font/woff2",
    txt: "text/plain; charset=utf-8",
};
export function webFileType(path: string) {
    const ext = path.split(".").at(-1)?.toLowerCase() ?? "";
    return Object.hasOwn(types, ext) ? types[ext]! : "application/octet-stream";
}
/** Match exactly one spelling in a ZIP, a manifest and a URL. */
export function validWebPath(path: string) {
    return (
        path.length <= 512 && path.split("/").every((part) => /^[A-Za-z0-9_@-][A-Za-z0-9_.@-]*$/u.test(part))
    );
}
export function checkWebFiles(files: readonly WebFile[]) {
    const paths = new Set<string>();
    let bytes = 0;
    if (files.length > webLimits.files) throw new Error("Too many app files.");
    for (const file of files) {
        if (
            !validWebPath(file.path) ||
            paths.has(file.path) ||
            !/^[a-f0-9]{64}$/u.test(file.sha256) ||
            !Number.isSafeInteger(file.size) ||
            file.size < 0
        )
            throw new Error("Invalid app file.");
        paths.add(file.path);
        bytes += file.size;
    }
    if (bytes > webLimits.bytes || !paths.has("index.html"))
        throw new Error("Missing index.html or app exceeds the size limit.");
}
export async function webDigest(bytes: ArrayBuffer) {
    const hash = await crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
}
export async function verifiedFile(file: WebFile, body: Blob) {
    if (body.size !== file.size || (await webDigest(await body.arrayBuffer())) !== file.sha256)
        throw new Error("App file checksum mismatch for " + file.path + ".");
    return body;
}

export const links = {
    css: '<link rel="stylesheet" href="./app.css">',
    script: '<script src="./app.js"></script>',
};
export type FileReader<F extends WebFile = WebFile> = (file: F) => Promise<Blob>;
/** Convert the build tool's asset links into one sandboxed document from
 * locally authorized bytes. No network origin or object URL is needed. */
export async function webAppDocument<F extends WebFile>(files: readonly F[], read: FileReader<F>) {
    checkWebFiles(files);
    const contents = new Map<string, string>();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for (const file of files) {
        if (!["index.html", "app.js", "app.css"].includes(file.path))
            throw new Error("Bundle external assets before installing in the offline shell.");
        const bytes = await verifiedFile(file, await read(file));
        contents.set(file.path, decoder.decode(await bytes.arrayBuffer()));
    }
    const html = contents.get("index.html")!;
    const inserts: { offset: number; length: number; markup: string }[] = [];
    if (!html.trim()) throw new Error("Empty app document.");
    for (const [name, link, tag] of [
        ["app.js", links.script, "script"],
        ["app.css", links.css, "style"],
    ] as const) {
        const source = contents.get(name);
        if (source === undefined && !html.includes(link)) continue;
        if (
            source === undefined ||
            html.split(link).length !== 2 ||
            source.toLowerCase().includes("</" + tag)
        )
            throw new Error("Invalid bundled app reference for " + name + ".");
        inserts.push({
            offset: html.indexOf(link),
            length: link.length,
            markup: "<" + tag + ">" + source + "</" + tag + ">",
        });
    }
    // Resolve both offsets on the original template. A script can legally
    // contain the literal stylesheet tag (or a replacement pattern).
    return inserts
        .sort((a, b) => b.offset - a.offset)
        .reduce(
            (result, { offset, length, markup }) =>
                result.slice(0, offset) + markup + result.slice(offset + length),
            html
        );
}

/** Call this only after resolving the release under the request's policy.
 * Public cacheability requires an immutable versioned URL and public bytes.
 * A direct browser load has no shell RPC bridge or same-origin privileges. */
export async function serveWebFile<F extends WebFile>(
    request: Request,
    file: F,
    read: FileReader<F>,
    options: { readonly publicImmutable?: boolean } = {}
) {
    if (request.method !== "GET" && request.method !== "HEAD")
        return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
    if (
        !validWebPath(file.path) ||
        !Number.isSafeInteger(file.size) ||
        file.size < 0 ||
        file.size > webLimits.bytes ||
        !/^[a-f0-9]{64}$/u.test(file.sha256) ||
        request.headers.get("Service-Worker") ||
        request.headers.get("Sec-Fetch-Dest") === "serviceworker"
    )
        return new Response(null, { status: 404 });
    const etag = '"' + file.sha256 + '"';
    const headers = new Headers({
        "Content-Type": webFileType(file.path),
        "X-Content-Type-Options": "nosniff",
        // The sandbox gives the document an opaque origin. It may still
        // load the published stylesheet and script, without a data grant.
        "Cross-Origin-Resource-Policy": options.publicImmutable ? "cross-origin" : "same-origin",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy":
            "sandbox allow-scripts; default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; base-uri 'none'; form-action 'none'; worker-src 'none'",
        "Cache-Control": options.publicImmutable
            ? "public, max-age=31536000, immutable"
            : "private, no-cache",
        ETag: etag,
    });
    const matches = request.headers
        .get("If-None-Match")
        ?.split(",")
        .some((token) => token.trim().replace(/^W\//u, "") === etag || token.trim() === "*");
    if (matches) return new Response(null, { status: 304, headers });
    headers.set("Content-Length", String(file.size));
    const data = request.method === "HEAD" ? null : await verifiedFile(file, await read(file));
    return new Response(data, { headers });
}
