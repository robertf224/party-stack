import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "vite-plus/test";

const execute = promisify(execFile);
const cli = fileURLToPath(new URL("../lib/cli.js", import.meta.url));

test("only the opt-in CLI emits collection descriptors, using the same namespace and extension policy", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "party-adapter-"));
    try {
        await mkdir(join(cwd, "node_modules"));
        const vp = await realpath(fileURLToPath(new URL("../node_modules/vite-plus", import.meta.url)));
        await symlink(vp, join(cwd, "node_modules/vite-plus"), "dir");
        const ir = {
            types: [],
            actionTypes: [],
            functions: [],
            linkTypes: [],
            objectTypes: [
                {
                    name: "Item",
                    displayName: "Item",
                    pluralDisplayName: "Items",
                    primaryKey: "slug",
                    properties: [{ name: "slug", displayName: "Slug", type: { kind: "string", value: {} } }],
                },
            ],
        };
        await writeFile(join(cwd, "ontology.ts"), `export default ${JSON.stringify(ir)};`);
        const generate = (dir: string, ...flags: string[]) =>
            execute(
                process.execPath,
                [
                    cli,
                    "generate",
                    "--ontology",
                    "ontology.ts",
                    "--namespace",
                    "Shop",
                    "--outDir",
                    dir,
                    ...flags,
                ],
                { cwd }
            );
        await generate("full");
        const full = await readFile(join(cwd, "full/collections.ts"), "utf8");
        expect(full).toContain('from "@party-stack/ontology-tanstack-db"');
        expect(full).toContain('import type { ShopOntology } from "./types.js"');
        expect(full).toContain('Item: "slug"');
        expect(await readFile(join(cwd, "full/query.ts"), "utf8")).toContain(
            'from "@party-stack/ontology/query"'
        );
        await generate("bare", "--no-js-extensions");
        expect(await readFile(join(cwd, "bare/collections.ts"), "utf8")).toContain('from "./types"');
        await generate("models", "--no-live");
        expect((await readdir(join(cwd, "models"))).sort()).toEqual(["constants.ts", "types.ts"]);
    } finally {
        await rm(cwd, { recursive: true, force: true });
    }
}, 30_000);

test.each(["setup", "check"])("the %s command accepts the shared patch flags", async (command) => {
    const { stdout } = await execute(process.execPath, [cli, command, "--help"]);
    expect(stdout).toContain("--core-only");
    expect(stdout).toContain("--cwd");
    expect(stdout).toContain("--local");
});
