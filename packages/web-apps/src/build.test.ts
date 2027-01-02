import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { unpackWebApp } from "./archive.js";
import { bundleWebApp } from "./build.js";
import { webAppDocument } from "./release.js";

test("one portable document retains template markup and safely embeds literal closing tags", async () => {
    const dir = await mkdtemp(join(tmpdir(), "web-app-build-"));
    try {
        const entry = join(dir, "app.ts");
        await writeFile(entry, 'import "./app.css"; document.title="hello </ScRipT> synthetic"');
        await writeFile(join(dir, "app.css"), 'h1::before { content: "say </style> hello" }');
        for (const minify of [false, true]) {
            const html = await bundleWebApp({ entry, html: "<body><h1>Notebook</h1></BODY>", minify });
            expect(html).toContain("<body><h1>Notebook</h1><style>");
            expect(html).toMatch(/<\/style><script>[\s\S]*document.title[\s\S]*<\/script><\/BODY>$/);
            expect(html.match(/<\/script>/gi)).toHaveLength(1);
            expect(html.match(/<\/style>/gi)).toHaveLength(1);
            const bytes = await bundleWebApp({
                entry,
                html: "<body><h1>Notebook</h1></BODY>",
                minify,
                format: "zip",
            });
            const files = await unpackWebApp(new Blob([new Uint8Array(bytes)]));
            expect(
                await webAppDocument(files, async (file) => files.find((row) => row.path === file.path)!.body)
            ).toBe(html);
        }
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
