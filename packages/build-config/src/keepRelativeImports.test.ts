import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { build as pack } from "vite-plus/pack";
import { describe, expect, it } from "vite-plus/test";
import { keepRelativeImports } from "./keepRelativeImports.js";

const project = (files: Record<string, string>) => {
    const root = mkdtempSync(path.join(tmpdir(), "keep-relative-imports-"));
    for (const [name, content] of Object.entries(files)) {
        mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
        writeFileSync(path.join(root, name), content);
    }
    return root;
};

/** Build as `vp pack` does for a library: unbundled, from src/ into lib/. */
const build = (root: string, entries: readonly string[], format: "esm" | "cjs" = "esm") =>
    pack({
        config: false,
        cwd: root,
        entry: entries.map((entry) => `src/${entry}`),
        root: "src",
        outDir: "lib",
        unbundle: true,
        fixedExtension: false,
        format,
        dts: false,
        logLevel: "silent",
        plugins: [keepRelativeImports()],
    });

describe("keepRelativeImports", () => {
    const files = {
        "package.json": '{ "type": "module" }',
        "src/index.ts": 'export * as Urls from "./Urls.js";\nexport * as Paths from "./nested/Paths.js";\n',
        "src/Urls.ts":
            'import { join } from "./nested/Paths.js";\nexport const extend = (a: string) => join(a);\n',
        "src/nested/Paths.ts": "export const join = (a: string) => a;\n",
    };

    it("leaves namespace re-exports and imports between modules as written", async () => {
        const root = project(files);
        await build(root, ["index.ts", "Urls.ts", "nested/Paths.ts"]);
        const index = readFileSync(path.join(root, "lib/index.js"), "utf8");
        expect(index).toContain('from "./Urls.js"');
        expect(index).toContain('from "./nested/Paths.js"');
        expect(index).not.toContain("__exportAll");
        expect(readFileSync(path.join(root, "lib/Urls.js"), "utf8")).toContain('from "./nested/Paths.js"');
    });

    it("fails a build that doesn't emit a file its imports name", async () => {
        const root = project(files);
        await expect(build(root, ["index.ts", "Urls.ts"])).rejects.toThrow("src/Urls.ts: ./nested/Paths.js");
    });

    it("fails a CommonJS build, whose files end in .cjs", async () => {
        const root = project(files);
        await expect(build(root, ["index.ts", "Urls.ts", "nested/Paths.ts"], "cjs")).rejects.toThrow(
            "doesn't emit"
        );
    });
});
