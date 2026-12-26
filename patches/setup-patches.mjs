// Included in each owning package at build time. Only Node and pnpm are
// available when running setup from a tarball or verifying a clean install.
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const workspace = "pnpm-workspace.yaml";
const previous = [
    "@party-stack/dependency-patches",
    "@party-stack/tanstack-db-patches",
    "@party-stack/patches",
];
const configDir = (root, name) => path.join(root, "node_modules/.pnpm-config", name);
const portable = (value) => value.split(path.sep).join("/");
const within = (root, absolute) => {
    const rel = path.relative(root, absolute);
    return !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep);
};
export function projectRoot(cwd) {
    let project;
    for (let dir = realpathSync(cwd); ; dir = path.dirname(dir)) {
        if (existsSync(path.join(dir, workspace))) return dir;
        if (!project && existsSync(path.join(dir, "package.json"))) project = dir;
        if (dir === path.dirname(dir)) break;
    }
    if (project) return project;
    throw new Error("Run from a pnpm project or pass --cwd with its directory.");
}

function pnpm(root, args, capture = false) {
    const output = execFileSync("pnpm", args, {
        cwd: root,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        stdio: ["inherit", capture ? "pipe" : "inherit", "inherit"],
    });
    return output?.trim();
}
function config(root, key) {
    const result = pnpm(root, ["config", "get", key, "--json", "--location=project"], true);
    if (!result || result === "undefined" || result === "null") return {};
    const value = JSON.parse(result);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid pnpm " + key);
    return value;
}
function setConfig(root, key, value) {
    pnpm(root, ["config", "set", "--location=project", "--json", key, JSON.stringify(value)]);
}

// Decide the entire migration before writing files. Only canonical paths of
// the old packages may migrate. A project can have its own patch at any other
// path, including a custom patch for an optional binding.
export function planPatches(root, dir, targets, existing, coreOnly) {
    const legacy = previous.map((name) => configDir(root, name));
    const entries = targets.map((target) => {
        const key = target.name + "@" + target.version;
        const file = key.replace("/", "__") + ".patch";
        const dest = path.join(dir, "patches", file);
        const current = existing[key] && path.resolve(root, existing[key]);
        const managed = current === dest || legacy.some((old) => current === path.join(old, "patches", file));
        return { ...target, key, file, dest, current, managed };
    });
    coreOnly ??=
        entries.some((t) => !t.optional && t.managed) && !entries.some((t) => t.optional && t.managed);
    const selected = entries.filter((t) => !coreOnly || !t.optional);
    // pnpm 10 expands workspace-relative mappings to absolute paths on
    // read. A write of that result must stay portable on another machine.
    const patches = Object.fromEntries(
        Object.entries(existing).map(([key, file]) => [
            key,
            portable(path.isAbsolute(file) && within(root, file) ? path.relative(root, file) : file),
        ])
    );
    for (const { key, current, managed, dest } of selected) {
        if (current && !managed)
            throw new Error(
                key +
                    " already has another patch. Resolve the patchedDependencies conflict before running setup."
            );
        patches[key] = portable(path.relative(root, dest));
    }
    const uses = (name, values) =>
        Object.values(values).some((file) => within(configDir(root, name), path.resolve(root, file)));
    const obsolete = previous.filter((name) => uses(name, existing) && !uses(name, patches));
    return { selected, patches, obsolete };
}

function verify(root, targets) {
    const projects = JSON.parse(
        pnpm(
            root,
            ["list", ...targets.map((target) => target.name), "--json", "--depth", "Infinity", "--recursive"],
            true
        )
    );
    const found = new Set();
    const seen = new Set();
    function visit(node) {
        for (const deps of [node.dependencies, node.devDependencies, node.optionalDependencies]) {
            for (const [name, child] of Object.entries(deps ?? {})) {
                const target = targets.find((t) => t.name === name);
                if (target && child.path && !seen.has(child.path)) {
                    seen.add(child.path);
                    const read = (file) => readFileSync(path.join(child.path, file), "utf8");
                    const { version } = JSON.parse(read("package.json"));
                    if (version !== target.version)
                        throw new Error(
                            "Unsupported installed " + name + "@" + version + ". Expected " + target.key + "."
                        );
                    for (const [file, check] of Object.entries(target.checks)) {
                        const source = read(file);
                        if (!(typeof check === "function" ? check(source) : check.test(source)))
                            throw new Error(
                                target.key +
                                    " is installed without the expected patch (" +
                                    file +
                                    "). Run pnpm install."
                            );
                    }
                    found.add(name);
                }
                visit(child);
            }
        }
    }
    projects.forEach(visit);
    for (const { key, name } of targets)
        if (!found.has(name)) throw new Error(key + " is not installed in this workspace.");
    console.log(targets.map((t) => t.key).join(", ") + " configured and installed.");
}

function run(command, targets) {
    const [action, ...args] = process.argv.slice(2);
    const setup = action === "setup";
    const optional = targets.some((t) => t.optional);
    const bool = { type: "boolean" };
    const { values: flags } = parseArgs({
        args,
        options: {
            cwd: { type: "string", default: process.cwd() },
            local: bool,
            help: { ...bool, short: "h" },
            ...(optional ? { "core-only": bool, "no-core-only": bool } : {}),
            ...(setup ? { "no-install": bool } : {}),
        },
    });
    if (flags.help || !action || action === "--help" || action === "-h") {
        console.log(
            "Usage: " +
                command +
                " <setup|check> [--cwd <dir>] [--local]" +
                (optional ? " [--core-only|--no-core-only]" : "") +
                "\nsetup copies the patches and runs pnpm install. Pass --no-install to defer installation." +
                "\ncheck verifies the configuration, patch files and installed packages." +
                "\n--local uses a checkout or unpacked package inside this workspace directly."
        );
        return;
    }
    if (!setup && action !== "check") throw new Error("Expected setup or check. See " + command + " --help.");
    if (flags["core-only"] && flags["no-core-only"])
        throw new Error("Choose either --core-only or --no-core-only.");
    const coreOnly = flags["no-core-only"] ? false : flags["core-only"];
    const root = projectRoot(flags.cwd);
    const pkg = realpathSync(fileURLToPath(new URL("../", import.meta.url)));
    if (
        flags.local &&
        (!within(root, pkg) || path.relative(root, pkg).split(path.sep).includes("node_modules"))
    )
        throw new Error(
            "--local requires a checkout or unpacked package inside the target workspace, outside node_modules."
        );
    const version = pnpm(root, ["--version"], true);
    const [major, minor, patch] = version.split(".").map(Number);
    if (!(major === 10 && (minor > 34 || (minor === 34 && patch >= 6))) && major !== 11)
        throw new Error("Use pnpm 10.34.6 or newer 10.x or pnpm 11.x. Found " + version + ".");
    const existing = config(root, "patchedDependencies");
    const dir = flags.local ? pkg : root;
    const { selected, patches, obsolete } = planPatches(root, dir, targets, existing, coreOnly);
    const folder = path.join(dir, "patches");
    if (lstatSync(folder, { throwIfNoEntry: false })?.isSymbolicLink())
        throw new Error("Cannot use a symlink as the patches directory.");
    const missing = [];
    for (const { key, file, current, dest } of selected) {
        if (!setup && current !== dest)
            throw new Error("Missing pnpm patch configuration for " + key + ". Run " + command + " setup.");
        const source = readFileSync(path.join(pkg, "patches", file));
        const stat = lstatSync(dest, { throwIfNoEntry: false });
        if (!stat) {
            if (!setup) throw new Error("Missing patch for " + key + ". Run " + command + " setup.");
            missing.push({ dest, source });
        } else if (!stat.isFile() || !readFileSync(dest).equals(source)) {
            throw new Error(
                "Patch differs from the packaged fix for " + key + ". Resolve it manually at " + dest + "."
            );
        }
    }
    if (setup) {
        const deps = obsolete.length ? config(root, "configDependencies") : {};
        if (missing.length) mkdirSync(folder, { recursive: true });
        for (const { dest, source } of missing) writeFileSync(dest, source, { flag: "wx" });
        const manifest = path.join(root, workspace);
        if (!existsSync(manifest)) writeFileSync(manifest, "", { flag: "wx" });
        if (selected.some(({ current, dest }) => current !== dest))
            setConfig(root, "patchedDependencies", patches);
        if (obsolete.some((name) => Object.hasOwn(deps, name))) {
            for (const name of obsolete) delete deps[name];
            setConfig(root, "configDependencies", deps);
        }
        if (flags["no-install"]) {
            console.log("Registered patches. Run pnpm install to apply them.");
            return;
        }
        pnpm(root, ["install", "--no-frozen-lockfile"]);
    }
    verify(root, selected);
}

export function configurePatches(command, targets) {
    try {
        run(command, targets);
    } catch (error) {
        console.error(command + ": " + error.message);
        process.exitCode = 1;
    }
}
