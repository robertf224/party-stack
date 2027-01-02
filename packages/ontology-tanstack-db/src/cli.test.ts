import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "vite-plus/test";

const execute = promisify(execFile);
const cli = fileURLToPath(new URL("../cli.mjs", import.meta.url));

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

test.each(["setup", "check"])("the %s command documents the adapter patch flags", async (command) => {
    const { stdout } = await execute(process.execPath, [cli, command, "--help"]);
    expect(stdout).toContain("--core-only");
    expect(stdout).toContain("--cwd");
    expect(stdout).toContain("--local");
});

const core = "@tanstack__db@1.0.0-rc.1.8.patch";
const react = "@tanstack__react-db@1.0.0-rc.1.8.patch";
test("setup from a nested application preserves custom patches, existing selections and portable paths", async () => {
    const root = await mkdtemp(join(tmpdir(), "adapter-setup-"));
    const workspace = join(root, "pnpm-workspace.yaml");
    const cwd = join(root, "app");
    const target = join(root, "patches");
    try {
        await mkdir(cwd);
        await writeFile(join(cwd, "package.json"), '{"private":true}');
        await writeFile(
            workspace,
            [
                "patchedDependencies:",
                '  "@tanstack/db@1.0.0-rc.1.8": node_modules/.pnpm-config/@party-stack/tanstack-db-patches/patches/' +
                    core,
                '  "@tanstack/react-db@1.0.0-rc.1.8": patches/react-custom.patch',
            ].join("\n") + "\n"
        );
        const alias = join(root, "via-symlink");
        await symlink(cwd, alias, "dir");
        const setup = (...flags: string[]) =>
            execute(process.execPath, [cli, "setup", "--no-install", "--cwd", alias, ...flags]);
        await setup();
        expect(await readdir(target)).toEqual([core]);
        const yaml = await readFile(workspace, "utf8");
        expect(yaml).toContain("patches/react-custom.patch");
        expect(yaml).not.toContain("node_modules");
        expect(yaml).not.toContain(root);
        await expect(setup("--no-core-only")).rejects.toThrow("already has another patch");
        await expect(setup("--local")).rejects.toThrow("--local");
        expect(await readFile(workspace, "utf8")).toEqual(yaml);
        expect(await readdir(target)).toEqual([core]);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
}, 30_000);

test("a conflicting file aborts the entire setup without overwriting the user's patch", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "adapter-conflict-"));
    try {
        await writeFile(join(cwd, "package.json"), '{"private":true}');
        const cmd = [cli, "setup", "--no-install"];
        const patches = join(cwd, "patches");
        await mkdir(patches);
        await writeFile(join(patches, react), "custom");
        await expect(execute(process.execPath, cmd, { cwd })).rejects.toThrow("Patch differs");
        expect(await readFile(join(patches, react), "utf8")).toBe("custom");
        expect(await readdir(patches)).toEqual([react]);
        expect(await readdir(cwd)).not.toContain("pnpm-workspace.yaml");
    } finally {
        await rm(cwd, { recursive: true, force: true });
    }
}, 30_000);
