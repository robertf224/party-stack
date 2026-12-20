import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "vite-plus/test";

const cli = fileURLToPath(new URL("../cli.mjs", import.meta.url));
const name = "@op-engineering__op-sqlite@18.2.5.patch";
const run = promisify(execFile);

test("worker setup migrates only SQLite and leaves the DB config dependency available", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "worker-patches-"));
    try {
        const pkg = join(cwd, "package.json");
        const yaml = join(cwd, "pnpm-workspace.yaml");
        const legacy = "node_modules/.pnpm-config/@party-stack/dependency-patches/patches/";
        await writeFile(pkg, '{"private":true}');
        await writeFile(
            yaml,
            [
                "patchedDependencies:",
                '  "@op-engineering/op-sqlite@18.2.5": ' + legacy + name,
                '  "@tanstack/db@1.0.0-rc.1.8": ' + legacy + "@tanstack__db@1.0.0-rc.1.8.patch",
            ].join("\n") + "\n"
        );
        const command = [cli, "setup", "--no-install"];
        await run(process.execPath, command, { cwd });
        expect(await readdir(join(cwd, "patches"))).toEqual([name]);
        const result = await readFile(yaml, "utf8");
        expect(result).toContain("patches/" + name);
        expect(result).toContain(legacy + "@tanstack__db@");
        expect(result).not.toContain(legacy + name);
        expect(result).not.toContain(cwd);
        await run(process.execPath, command, { cwd });
        expect(await readFile(yaml, "utf8")).toBe(result);
        await expect(run(process.execPath, [...command, "--core-only"], { cwd })).rejects.toThrow(
            "core-only"
        );
        await mkdir(join(cwd, "nested"));
        await expect(run(process.execPath, [cli, "check"], { cwd: join(cwd, "nested") })).rejects.toThrow(
            "is not installed"
        );
    } finally {
        await rm(cwd, { recursive: true, force: true });
    }
}, 30_000);
