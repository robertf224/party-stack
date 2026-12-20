// Test the files pnpm actually publishes from a clean consumer. No workspace
// symlinks, app-specific registry, Expo build or shared installer required.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    realpathSync,
    readFileSync,
    readdirSync,
    renameSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { projectRoot } from "./setup-patches.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const scratch = mkdtempSync(path.join(tmpdir(), "party-stack-patches-"));
let root = path.join(scratch, "consumer");
const versions = {
    "@tanstack/db": "1.0.0-rc.1.8",
    "@tanstack/react-db": "1.0.0-rc.1.8",
    "@op-engineering/op-sqlite": "18.2.5",
};
const db = "@tanstack/db",
    react = "@tanstack/react-db",
    sqlite = "@op-engineering/op-sqlite";
const file = (name) => name.replace("/", "__") + "@" + versions[name] + ".patch";
const manifest = path.join(root, "pnpm-workspace.yaml");
const read = (path) => readFileSync(path, "utf8");
const json = (path) => JSON.parse(read(path));
const run = (cwd, bin, args) =>
    execFileSync(bin, args, {
        cwd,
        encoding: "utf8",
        env: {
            ...process.env,
            npm_config_ignore_scripts: "true",
            npm_config_auto_install_peers: "false",
            npm_config_prefer_offline: "true",
        },
        stdio: ["ignore", "pipe", "pipe"],
    });
function unpack(owner, expected) {
    const dest = path.join(scratch, owner);
    mkdirSync(dest);
    run(path.join(repo, "packages", owner), "pnpm", ["pack", "--pack-destination", dest]);
    const [archive] = readdirSync(dest);
    run(dest, "tar", ["-xzf", archive, "--strip-components=1"]);
    const pkg = json(path.join(dest, "package.json"));
    assert.deepEqual(readdirSync(path.join(dest, "patches")).sort(), expected.map(file).sort());
    const cli = path.resolve(dest, pkg.bin[owner]);
    assert.ok(statSync(cli).mode & 0o111);
    return (...args) => run(root, process.execPath, [cli, ...args]);
}
function init(names) {
    mkdirSync(root, { recursive: true });
    writeFileSync(
        path.join(root, "package.json"),
        JSON.stringify({
            name: "patch-test",
            private: true,
            dependencies: Object.fromEntries(names.map((n) => [n, versions[n]])),
        })
    );
}
const frozen = () => {
    const lock = path.join(root, "pnpm-lock.yaml");
    const previous = read(lock);
    rmSync(path.join(root, "node_modules"), { recursive: true, force: true });
    run(root, "pnpm", ["install", "--frozen-lockfile"]);
    assert.equal(read(lock), previous);
};
try {
    const adapter = unpack("ontology-tanstack-db", [db, react]);
    const worker = unpack("expo-worker", [sqlite]);
    init([db]);
    assert.equal(projectRoot(root), realpathSync(root));
    const npmrc = path.join(root, ".npmrc");
    writeFileSync(npmrc, "auto-install-peers=false\n");
    adapter("setup", "--core-only");
    assert.deepEqual(readdirSync(path.join(root, "patches")), [file(db)]);
    assert.equal(read(npmrc), "auto-install-peers=false\n");
    adapter("setup", "--no-install");
    frozen();
    adapter("check");
    console.log("Core-only setup and clean frozen install passed.");
    init([db, react, sqlite]);
    adapter("setup", "--no-core-only", "--no-install");
    worker("setup");
    const yaml = read(manifest);
    assert.ok(!yaml.includes(scratch) && !yaml.includes("node_modules"));
    frozen();
    adapter("check");
    worker("check");
    assert.equal(read(manifest), yaml);
    console.log("Both packed CLIs verified their installed patches after a clean frozen install.");

    // Reproduce upgrading a workspace on the previous config package. One
    // owner must not remove a dependency that the other owner still needs.
    const legacy = "@party-stack/dependency-patches";
    rmSync(root, { recursive: true });
    init([db, react, sqlite]);
    writeFileSync(manifest, "autoInstallPeers: false\n");
    run(root, "pnpm", ["add", "--config", legacy + "@0.4.1"]);
    const mappings = Object.fromEntries(
        Object.keys(versions).map((name) => [
            name + "@" + versions[name],
            "node_modules/.pnpm-config/" + legacy + "/patches/" + file(name),
        ])
    );
    run(root, "pnpm", [
        "config",
        "set",
        "--location=project",
        "--json",
        "patchedDependencies",
        JSON.stringify(mappings),
    ]);
    worker("setup", "--no-install");
    assert.ok(read(manifest).includes(legacy));
    assert.ok(!read(manifest).includes(scratch));
    assert.deepEqual(readdirSync(path.join(root, "patches")), [file(sqlite)]);
    adapter("setup");
    assert.ok(!read(manifest).includes(legacy));
    const moved = path.join(scratch, "moved");
    renameSync(root, moved);
    root = moved;
    assert.ok(!read(path.join(moved, "pnpm-workspace.yaml")).includes(scratch));
    rmSync(path.join(moved, "node_modules"), { recursive: true, force: true });
    run(moved, "pnpm", ["install", "--frozen-lockfile"]);
    assert.ok(!existsSync(path.join(moved, "node_modules/.pnpm-config", legacy)));
    adapter("check");
    worker("check");
    console.log("Legacy migration, relocation and frozen install passed.");
} catch (error) {
    if (error.stdout) console.error(error.stdout.slice(-1800));
    throw error;
} finally {
    rmSync(scratch, { recursive: true, force: true });
}
