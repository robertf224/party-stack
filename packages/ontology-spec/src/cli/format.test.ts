import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { formatGeneratedFile, projectFormatter } from "./format.js";

const directories: string[] = [];

afterEach(async () => {
    await Promise.all(
        directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))
    );
});

async function createDirectory(): Promise<string> {
    const directory = await mkdtemp(join(tmpdir(), "ontology-format-"));
    directories.push(directory);
    return directory;
}

// This package installs Vite+, so its own formatter stands in for a consumer project's.
const format = await projectFormatter(import.meta.dirname);

describe("generated file formatting", () => {
    it("formats with the project's Vite+ formatter, and leaves code as printed without one", async () => {
        expect(format).toBeTypeOf("function");
        const directory = await createDirectory();
        expect(
            await formatGeneratedFile(join(directory, "types.ts"), "export const a={b:1}", {
                formatter: false,
            })
        ).toBe("// Auto-generated file - do not edit manually\n\nexport const a={b:1}");
    });

    it("uses a fixed style regardless of consumer configuration", async () => {
        const directory = await createDirectory();
        const app = join(directory, "app");
        await mkdir(app);
        const input = "export const value = {\nname: 'test',\n};";
        const before = await formatGeneratedFile(join(app, "generated/types.ts"), input, {
            formatter: format,
        });
        await writeFile(join(directory, "vite.config.ts"), "throw new Error('must not load Vite config');");
        await writeFile(join(app, ".oxfmtrc.json"), JSON.stringify({ tabWidth: 2, singleQuote: true }));
        await writeFile(join(app, ".editorconfig"), "[*]\nindent_size = 8\n");
        const after = await formatGeneratedFile(join(app, "generated/types.ts"), input, {
            formatter: format,
        });
        expect(after).toBe(before);
        expect(after).toContain('    name: "test",');
        expect(after).toMatch(/^\/\/ Auto-generated file - do not edit manually\n\nexport/);
    });

    it("preserves generator import order", async () => {
        const directory = await createDirectory();
        const output = await formatGeneratedFile(
            join(directory, "types.ts"),
            `import type { Z } from "z";
import { A } from "a";
export const value = A;`,
            { formatter: format }
        );
        expect(output.indexOf("import type { Z }")).toBeLessThan(output.indexOf("import { A }"));
    });

    it("rejects invalid generated TypeScript instead of writing unformatted output", async () => {
        const directory = await createDirectory();
        await expect(
            formatGeneratedFile(join(directory, "types.ts"), "export const = ;", { formatter: format })
        ).rejects.toThrow("Could not format generated file");
    });
});
