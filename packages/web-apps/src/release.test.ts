import { zipSync, strToU8 } from "fflate";
import { expect, test } from "vite-plus/test";
import { packageWebApp, unpackWebApp } from "./archive.js";
import { checkWebFiles, webAppDocument, serveWebFile, webLimits, webDigest } from "./release.js";

const input = {
    html: "<body><h1>Demo</h1></body>",
    script: 'document.title="$&";',
    styles: "h1{color:green}",
};
const blob = (bytes: Uint8Array) => new Blob([new Uint8Array(bytes)]);
test("the archive has real routes and the same verified app works without a URL", async () => {
    const data = packageWebApp(input);
    expect(packageWebApp(input)).toEqual(data);
    const files = await unpackWebApp(blob(data));
    expect(files.map((file) => file.path)).toEqual(["app.css", "app.js", "index.html"]);
    const markup = await files[2]!.body.text();
    expect(markup).toContain('src="./app.js"');
    expect(markup).toContain('href="./app.css"');
    const render = () => webAppDocument(files, async (file) => files.find((f) => f.path === file.path)!.body);
    expect(await render()).toBe(
        '<body><h1>Demo</h1><style>h1{color:green}</style><script>document.title="$&";</script></body>'
    );
    const source = `document.title='<link rel="stylesheet" href="./app.css">';`;
    const withLink = await unpackWebApp(blob(packageWebApp({ ...input, script: source })));
    expect(
        await webAppDocument(withLink, async (file) => withLink.find((f) => f.path === file.path)!.body)
    ).toContain(source);
    const tampered = files.map((f) => (f.path === "app.js" ? { ...f, sha256: "0".repeat(64) } : f));
    await expect(
        webAppDocument(tampered, async (file) => files.find((f) => f.path === file.path)!.body)
    ).rejects.toThrow("checksum");
    expect(() => checkWebFiles([...files, files[0]!])).toThrow();
    const next = await unpackWebApp(blob(packageWebApp({ ...input, script: "alert(1)" })));
    expect(next.filter((f, i) => f.sha256 !== files[i]!.sha256).map((f) => f.path)).toEqual(["app.js"]);
});
test("rejects malformed paths, unsupported archive layouts, corrupt data and expansion over budget", async () => {
    const page = strToU8("hello world");
    for (const path of [
        "../other",
        "/app.js",
        "./app.js",
        "sub//app",
        "%2e%2e/app",
        "sub\\other",
        "a?b",
        "x#y",
        "dir/../a",
    ]) {
        await expect(unpackWebApp(blob(zipSync({ "index.html": page, [path]: page })))).rejects.toThrow();
    }
    const stored = zipSync({ "index.html": page }, { level: 0 });
    const corrupt = stored.slice();
    corrupt[40] = 255;
    const wrongName = stored.slice();
    wrongName[30] = 65;
    const huge = stored.slice();
    new DataView(huge.buffer).setUint32(22, webLimits.bytes + 1, true);
    const duplicate = zipSync({ "index.html": page, "a.js": page, "b.js": page }, { level: 0 });
    for (let i = 0; i < duplicate.length; i++)
        if (duplicate[i] === 98 && duplicate[i + 1] === 46) duplicate[i] = 97;
    const oversized = zipSync({ "index.html": new Uint8Array(webLimits.bytes + 1) });
    const excess = zipSync({
        "index.html": page,
        ...Object.fromEntries(Array.from({ length: webLimits.files }, (_, i) => [i, page])),
    });
    for (const bytes of [
        stored.slice(0, -1),
        corrupt,
        wrongName,
        huge,
        duplicate,
        oversized,
        excess,
        new Uint8Array(42),
    ]) {
        await expect(unpackWebApp(blob(bytes))).rejects.toThrow();
    }
});
test("a declared digest enables HEAD and conditional GET without opening an asset", async () => {
    const body = new Blob(["test"]);
    const file = { path: "bundle/x.js", size: 4, sha256: await webDigest(await body.arrayBuffer()) };
    let reads = 0;
    const fetch = (init: RequestInit = {}) =>
        serveWebFile(new Request("https://demo.example/r/bundle/x.js", init), file, async () => {
            reads++;
            return body;
        });
    const head = await fetch({ method: "HEAD" });
    expect(head.headers.get("cache-control")).toBe("private, no-cache");
    expect(head.headers.get("content-length")).toBe("4");
    const tag = head.headers.get("etag")!;
    expect((await fetch({ headers: { "If-None-Match": "W/" + tag } })).status).toBe(304);
    expect((await fetch({ headers: { "Service-Worker": "script" } })).status).toBe(404);
    expect((await fetch({ method: "POST" })).status).toBe(405);
    expect(reads).toBe(0);
    const actual = await fetch();
    expect(actual.headers.get("cache-control")).toBe("private, no-cache");
    expect(actual.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(actual.headers.get("content-type")).toContain("javascript");
    expect(await actual.text()).toBe("test");
    expect(reads).toBe(1);
});
