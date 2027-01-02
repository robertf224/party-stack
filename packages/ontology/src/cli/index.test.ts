import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { decodeRelease, decodeGraph } from "@party-stack/ontology-storage/module";
import { afterEach, describe, expect, it } from "vite-plus/test";

const execFileAsync = promisify(execFile);
const directories: string[] = [];

afterEach(async () => {
    await Promise.all(
        directories.splice(0).map((directory) =>
            rm(directory, {
                recursive: true,
                force: true,
            })
        )
    );
});

describe("ontology CLI", () => {
    it("generates identical files without evaluating consumer Vite config", async () => {
        const cwd = await mkdtemp(resolve(tmpdir(), "ontology-generate-"));
        directories.push(cwd);
        const cliPath = fileURLToPath(new URL("../../lib/cli/index.js", import.meta.url));
        const schemaPath = fileURLToPath(new URL("../../../ontology-spec/src/ir/schema.ts", import.meta.url));
        const generate = () =>
            execFileAsync(
                process.execPath,
                [cliPath, "generate", "--ontology", schemaPath, "--outDir", "generated"],
                { cwd }
            );
        await generate();
        const names = ["types.ts", "builders.ts", "constants.ts"];
        const before = await Promise.all(
            names.map((name) => readFile(resolve(cwd, "generated", name), "utf8"))
        );
        await writeFile(resolve(cwd, "vite.config.ts"), "throw new Error('Vite config evaluated');");
        await writeFile(resolve(cwd, ".oxfmtrc.json"), JSON.stringify({ tabWidth: 2, singleQuote: true }));
        await generate();
        const after = await Promise.all(
            names.map((name) => readFile(resolve(cwd, "generated", name), "utf8"))
        );
        expect(after).toEqual(before);
        for (const output of after) {
            expect(output).toMatch(/^\/\/ Auto-generated file - do not edit manually\n\n/);
        }
    }, 20_000);

    it("does not evaluate pull configuration for help commands", async () => {
        const cwd = await mkdtemp(resolve(tmpdir(), "ontology-cli-"));
        directories.push(cwd);
        const configPath = resolve(cwd, "src/ontology/config.ts");
        await mkdir(dirname(configPath), {
            recursive: true,
        });
        await writeFile(configPath, `throw new Error("pull config evaluated");`);
        const cliPath = fileURLToPath(new URL("../../lib/cli/index.js", import.meta.url));

        const rootHelp = await execFileAsync(process.execPath, [cliPath, "--help"], { cwd });
        expect(rootHelp.stdout).toContain("Generate and pull ontology files");
        const generateHelp = await execFileAsync(process.execPath, [cliPath, "generate", "--help"], { cwd });
        expect(generateHelp.stdout).toContain("Generate ontology types");
        const pullHelp = await execFileAsync(process.execPath, [cliPath, "pull", "--help"], { cwd });
        expect(pullHelp.stdout).toContain("Pull ontology metadata");
    }, 20_000);

    it("builds, generates a typed upgrade and deploys to the same local target across processes", async () => {
        const root = fileURLToPath(new URL("../../", import.meta.url));
        const cwd = await mkdtemp(resolve(root, ".test-release-"));
        directories.push(cwd);
        const command = (...args: string[]) =>
            execFileAsync(process.execPath, [resolve(root, "lib/cli/index.js"), ...args], { cwd });
        const write = (name: string, text: string) => writeFile(resolve(cwd, name), text);
        const read = (name: string) => readFile(resolve(cwd, name), "utf8");
        await mkdir(resolve(cwd, "src/ontology"), { recursive: true });
        await write(
            "src/ontology/config.ts",
            [
                'import { localTarget } from "@party-stack/ontology/module/node";',
                'export default { targets: { local: localTarget({ owner: "test", namespace: "tasks", dataDirectory: "./data" }) } };',
            ].join("\n")
        );
        const schema = (members: string) =>
            [
                'import { schema as s } from "@party-stack/ontology";',
                "export default s.ontology({ objectTypes: { Task: s.objectType({properties:{id:s.string(), " +
                    members +
                    '},primaryKey: "id"}) } });',
            ].join("\n");
        await write("src/ontology/ontology.ts", schema('priority:{type:s.string(),id:"rank"}'));
        await write(
            "src/ontology/module.ts",
            'import ontology from "./ontology.js"; export default { ontology };'
        );
        await command("build", "--out", "before.json");
        const previous = decodeRelease(await read("before.json"));
        await expect(
            command("deploy", "--release", "before.json", "--target", "local", "--expect", "different")
        ).rejects.toThrow("Unexpected release ID");
        const deploy = (release: string) => command("deploy", "--release", release, "--target", "local");
        expect((await deploy("before.json")).stdout).toContain("Deployed " + previous.id);
        await write("src/ontology/ontology.ts", schema('importance:{type:s.integer(),id:"rank"}'));
        const generate = () => command("migrate", "generate", "--from", "before.json", "--outDir", "upgrade");
        await generate();
        const output = await read("upgrade/index.ts");
        expect(output).toContain('cast(row["priority"], "integer")');
        expect(output).not.toContain("review(");
        expect(await read("upgrade/before.ts")).toContain('id: "rank"');
        await write("upgrade/index.ts", output + "\n// reviewed\n");
        await expect(generate()).rejects.toThrow("EEXIST");
        expect(await read("upgrade/index.ts")).toContain("// reviewed");
        await write(
            "src/ontology/module.ts",
            'import ontology from "./ontology.js"; import migration from "../../upgrade/index.js"; export default { ontology, migrations:[migration] };'
        );
        await execFileAsync(
            process.execPath,
            [
                resolve(root, "node_modules/typescript/bin/tsc"),
                "--ignoreConfig",
                "--noEmit",
                "--strict",
                "--skipLibCheck",
                "--module",
                "nodenext",
                "--target",
                "es2023",
                "src/ontology/module.ts",
            ],
            { cwd }
        );
        await command("build", "--out", "after.json");
        const next = decodeRelease(await read("after.json"));
        expect(next.id).not.toBe(previous.id);
        expect(next.manifest.migrations?.[0]?.from.revision).toBe(previous.manifest.revision);
        expect((await deploy("after.json")).stdout).toContain("Deployed " + next.id);
        expect((await deploy("after.json")).stdout).toContain("Already installed " + next.id);
        await expect(command("build", "--out", "before.json")).rejects.toThrow("Refusing to replace");
        expect(decodeRelease(await read("before.json")).id).toBe(previous.id);
    }, 60_000);

    it("retains a verified equivalent release and requires review for data loss and new values", async () => {
        const root = fileURLToPath(new URL("../../", import.meta.url));
        const cwd = await mkdtemp(resolve(root, ".test-release-"));
        directories.push(cwd);
        const command = (...args: string[]) =>
            execFileAsync(process.execPath, [resolve(root, "lib/cli/index.js"), ...args], { cwd });
        const emit = (fields: string, migration = false) =>
            writeFile(
                resolve(cwd, "source.ts"),
                [
                    'import { schema as s } from "@party-stack/ontology";',
                    migration ? 'import change from "./draft/index.js";' : "",
                    "const ontology = s.ontology({ objectTypes: { Task: s.objectType({properties:{" +
                        fields +
                        '},primaryKey:"id"}) } });',
                    "export default { ontology" + (migration ? ", migrations: [change]" : "") + " };",
                ].join("\n")
            );
        const build = (path: string) => command("build", "--module", "source.ts", "--out", path);
        const before = resolve(cwd, "v1.json");
        await emit("id:s.string(), title:s.string()");
        await build(before);
        const original = await readFile(before, "utf8");
        await emit("title:s.string(), id:s.string()");
        await build(before);
        expect(await readFile(before, "utf8")).toBe(original);
        await emit("id:s.string(), active:s.boolean()");
        await command("migrate", "generate", "--from", before, "--to", "source.ts", "--outDir", "draft");
        const path = resolve(cwd, "draft/index.ts");
        const suggested = await readFile(path, "utf8");
        expect(suggested).toContain('review("Confirm removal or map Task.title")');
        expect(suggested).toContain('review("Supply Task.active")');
        await emit("id:s.string(), active:s.boolean()", true);
        await expect(build("v2.json")).rejects.toThrow("Confirm removal");
        const removalsAccepted = suggested.replace('review("Confirm removal or map Task.title");', "");
        await writeFile(path, removalsAccepted);
        await expect(build("v2.json")).rejects.toThrow("Supply Task.active");
        await writeFile(path, removalsAccepted.replace('review("Supply Task.active")', "false"));
        await build("v2.json");
        const release = decodeRelease(await readFile(resolve(cwd, "v2.json"), "utf8"));
        expect(release.manifest.migrations).toHaveLength(1);
        const corrupt = JSON.parse(original);
        corrupt.value = null;
        const broken = JSON.stringify(corrupt);
        await writeFile(before, broken);
        await emit("id:s.string(), title:s.string()");
        await expect(build(before)).rejects.toThrow("Refusing to replace");
        expect(await readFile(before, "utf8")).toBe(broken);
    }, 60_000);
});

it("locks a complete application and deploys the verified graph across processes", async () => {
    const root = fileURLToPath(new URL("../../", import.meta.url));
    const cwd = await mkdtemp(resolve(root, ".test-release-"));
    directories.push(cwd);
    const command = (...args: string[]) =>
        execFileAsync(process.execPath, [resolve(root, "lib/cli/index.js"), ...args], { cwd });
    const read = (name: string) => readFile(resolve(cwd, name), "utf8");
    const source = (version: string, label: string) =>
        writeFile(
            resolve(cwd, "src/ontology/module.ts"),
            [
                'import {schema as s} from "@party-stack/ontology";',
                'import {provide,implementOntology} from "@party-stack/ontology/module";',
                'const invoices=s.ontology({id:"invoices"});',
                'const billing=implementOntology(s.ontology({id:"billing"}),{version:"1.2.0",imports:{ledger:{ontology:invoices,range:"~2.1.0"}}});',
                'const home=implementOntology(s.ontology({id:"home",description:' +
                    JSON.stringify(label) +
                    '}),{imports:{billing:{ontology:billing.ontology,range:"^1.0.0"}}});',
                "export default provide(home,{billing:provide(billing,{ledger:implementOntology(invoices,{version:" +
                    JSON.stringify(version) +
                    "})})});",
            ].join("\n")
        );
    await mkdir(resolve(cwd, "src/ontology"), { recursive: true });
    await writeFile(
        resolve(cwd, "src/ontology/config.ts"),
        [
            'import {localTarget} from "@party-stack/ontology/module/node";',
            'import { Effect } from "effect";',
            'const tickets = new Map([["private-ticket", "installer"]]);',
            "const authenticate = c => Effect.succeed(tickets.get(c));",
            "const publication = {authenticate, authorize: user => Effect.succeed(user === 'installer')};",
            "const installation = {authenticate, authorize: () => Effect.succeed(true)};",
            'export default {targets:{demo:localTarget({deployment:"test",dataDirectory:"./demo",host:{publication,installation},credential:Effect.succeed("private-ticket")})}};',
        ].join("\n")
    );
    await source("2.1.1", "one");
    const build = (out: string, ...flags: string[]) => command("build", "--out", out, ...flags);
    await expect(build("one.json", "--frozen-lockfile")).rejects.toThrow("Missing ontology.lock");
    await build("one.json");
    const graph = decodeGraph(await read("one.json"));
    const original = await read("ontology.lock");
    expect(JSON.parse(original).packages[JSON.stringify(["root", "billing", "ledger"])]).toMatchObject({
        version: "2.1.1",
    });
    await source("2.1.1", "two");
    await build("two.json", "--frozen-lockfile");
    expect(decodeGraph(await read("two.json")).id).not.toBe(graph.id);
    await source("2.1.2", "two");
    await expect(build("changed.json", "--frozen-lockfile")).rejects.toThrow("lockfile");
    expect(await read("ontology.lock")).toBe(original);
    await expect(read("changed.json")).rejects.toMatchObject({ code: "ENOENT" });
    await build("changed.json", "--update-lockfile");
    expect(await read("ontology.lock")).not.toBe(original);
    const target = (release: string) => ["--release", release, "--target", "demo"];
    const review = async (release: string) => {
        const output = await command("plan", ...target(release));
        expect(output.stdout + output.stderr).not.toContain("private-ticket");
        const proposal = JSON.parse(output.stdout);
        expect(proposal.plan).toMatchObject({ name: "test", installedBy: "installer" });
        return proposal.review as string;
    };
    const deploy = (approval: string) =>
        command("deploy", ...target("one.json"), "--expect", graph.id, "--review", approval);
    await expect(command("deploy", ...target("one.json"))).rejects.toThrow("--review");
    const first = await review("one.json");
    await expect(deploy("wrong")).rejects.toThrow("installation plan changed");
    const deployed = await deploy(first);
    expect(deployed.stdout).toContain("Deployed " + graph.id);
    expect(deployed.stdout + deployed.stderr).not.toContain("private-ticket");
    await expect(deploy(first)).rejects.toThrow("installation plan changed");
    expect((await deploy(await review("one.json"))).stdout).toContain("Already installed " + graph.id);

    // A dependency disappearing must be checked even if the source would now
    // fit in a standalone release. The explicit update keeps this a deployment.
    await writeFile(
        resolve(cwd, "src/ontology/module.ts"),
        [
            'import {schema as s} from "@party-stack/ontology";',
            'import {implementOntology} from "@party-stack/ontology/module";',
            'export default implementOntology(s.ontology({id:"home",description:"one"}));',
        ].join("\n")
    );
    await expect(build("single.json", "--frozen-lockfile")).rejects.toThrow("lockfile");
    await expect(read("single.json")).rejects.toMatchObject({ code: "ENOENT" });
    await build("single.json", "--update-lockfile");
    const single = decodeGraph(await read("single.json"));
    expect(Object.keys(single.nodes)).toEqual([single.root]);
    await build("single.json", "--frozen-lockfile");
    expect(
        (await command("deploy", ...target("single.json"), "--review", await review("single.json"))).stdout
    ).toContain("Deployed " + single.id);
}, 60000);
