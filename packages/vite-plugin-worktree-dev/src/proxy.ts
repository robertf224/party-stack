import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { request } from "node:http";
import { request as httpsRequest } from "node:https";
import { dirname, join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { resolveUserHome, RouteStore } from "portless";

const execFileAsync = promisify(execFile);

const DEFAULT_TLD = "localhost";
const UNPRIVILEGED_PORT = 1355;

/** Settings for a proxy start, resolved the way Portless's own auto-start resolves them. */
export interface ProxyStartConfig {
    port: number;
    tls: boolean;
    /** Only set when Portless should start with something other than its `.localhost` default. */
    tlds?: string[];
}

/** Side effects of starting a proxy, replaceable in tests. */
export interface ProxyRuntime {
    /** Whether Portless can prompt for sudo or certificate trust on this terminal. */
    interactive: boolean;
    /** Whether this process may bind privileged ports without sudo. */
    privileged: boolean;
    isRunning(port: number): Promise<boolean>;
    isCATrusted(dir: string): Promise<boolean>;
    /** Run the installed Portless CLI and reject when it exits unsuccessfully. */
    run(args: string[], options: { dir: string; interactive: boolean }): Promise<void>;
}

function readPort(dir: string) {
    try {
        const port = Number(readFileSync(join(dir, "proxy.port"), "utf8").trim());
        return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined;
    } catch {
        return undefined;
    }
}

function readTlds(dir: string): string[] {
    for (const file of ["proxy.tlds", "proxy.tld"]) {
        try {
            const raw = readFileSync(join(dir, file), "utf8").trim();
            const tlds = (raw.startsWith("[") ? (JSON.parse(raw) as unknown[]) : raw.split(/[\n,]/))
                .filter((tld): tld is string => typeof tld === "string")
                .map((tld) => tld.trim().toLowerCase())
                .filter(Boolean);
            if (tlds.length > 0) return [...new Set(tlds)];
        } catch {
            // Fall back to the next file, then the default.
        }
    }
    return [DEFAULT_TLD];
}

function readState(dir: string) {
    const port = readPort(dir);
    if (port === undefined) return undefined;
    return { port, tld: readTlds(dir)[0]!, tls: existsSync(join(dir, "proxy.tls")) };
}

/**
 * The scheme, port and TLDs Portless would use to auto-start a stopped proxy:
 * explicit `PORTLESS_*` env first, then the most recent run's persisted
 * settings, then Portless's defaults (HTTPS on 443, or HTTP on 80, at `.localhost`).
 */
export function resolveStartConfig(dir: string, env: NodeJS.ProcessEnv = process.env): ProxyStartConfig {
    const persistedPort = readPort(dir);
    const persisted = persistedPort !== undefined;
    const tls =
        env.PORTLESS_HTTPS !== undefined
            ? !["0", "false"].includes(env.PORTLESS_HTTPS)
            : persisted
              ? existsSync(join(dir, "proxy.tls"))
              : true;
    let port = persistedPort ?? (tls ? 443 : 80);
    if (env.PORTLESS_PORT !== undefined) {
        port = Number(env.PORTLESS_PORT);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
            throw new Error("[portless] PORTLESS_PORT must be a port between 1 and 65535.");
        }
    }
    // An env TLD list reaches the CLI through its environment.
    const tlds = env.PORTLESS_TLD === undefined && persisted ? readTlds(dir) : undefined;
    return { port, tls, ...(tlds && (tlds.length > 1 || tlds[0] !== DEFAULT_TLD) ? { tlds } : {}) };
}

/** `proxy start` arguments that pin every resolved setting, so Portless cannot fall back to another port. */
export function proxyStartArgs(config: ProxyStartConfig): string[] {
    return [
        "proxy",
        "start",
        "--port",
        String(config.port),
        config.tls ? "--https" : "--no-tls",
        ...(config.tlds ?? []).flatMap((tld) => ["--tld", tld]),
    ];
}

function cliPath() {
    return join(dirname(fileURLToPath(import.meta.resolve("portless"))), "cli.js");
}

/** A command the developer can paste, naming the Portless version this plugin installed. */
function portlessCommand(args: string[]) {
    let version = "";
    try {
        const pkg = JSON.parse(readFileSync(join(dirname(cliPath()), "..", "package.json"), "utf8")) as {
            version?: string;
        };
        if (pkg.version) version = `@${pkg.version}`;
    } catch {
        // The unversioned command still works with a global install.
    }
    return `npx portless${version} ${args.join(" ")}`;
}

function isRunning(port: number): Promise<boolean> {
    // Portless also accepts plain HTTP on its TLS port for health checks.
    return new Promise((resolve) => {
        const req = request({ host: "127.0.0.1", port, method: "HEAD", path: "/" }, (res) => {
            res.resume();
            resolve(res.headers["x-portless"] === "1");
        });
        req.on("error", () => resolve(false));
        req.setTimeout(1000, () => req.destroy());
        req.end();
    });
}

/** Read-only version of Portless's own trust check: its marker, then the macOS trust settings. */
export async function isCATrusted(dir: string): Promise<boolean> {
    const ca = join(dir, "ca.pem");
    let fingerprint: string;
    try {
        fingerprint = createHash("sha256").update(readFileSync(ca)).digest("hex");
    } catch {
        return false;
    }
    try {
        const marker = readFileSync(join(dir, "ca.trusted"), "utf8").trim();
        if (marker === fingerprint || marker === `wsl:${fingerprint}`) return true;
    } catch {
        // No marker; Portless may still have been trusted another way.
    }
    if (process.platform !== "darwin") return false;
    try {
        await execFileAsync("security", ["verify-cert", "-c", ca, "-L", "-p", "ssl"], { timeout: 10_000 });
        return true;
    } catch {
        return false;
    }
}

function run(args: string[], options: { dir: string; interactive: boolean }) {
    const env: NodeJS.ProcessEnv = { ...process.env, PORTLESS_STATE_DIR: options.dir };
    // This is the resolved, installed dependency. Parent runner hints from
    // `pnpm exec vp dev` would otherwise misidentify it as an ephemeral install.
    delete env.npm_command;
    delete env.PNPM_SCRIPT_SRC_DIR;
    return new Promise<void>((resolve, reject) => {
        // Interactive starts share the terminal so Portless can prompt for sudo
        // and certificate trust, as its own auto-start does.
        const child = spawn(process.execPath, [cliPath(), ...args], {
            env,
            stdio: options.interactive ? "inherit" : ["ignore", "pipe", "pipe"],
            timeout: options.interactive ? 120_000 : 30_000,
        });
        let output = "";
        child.stdout?.on("data", (chunk: Buffer) => (output += chunk.toString()));
        child.stderr?.on("data", (chunk: Buffer) => (output += chunk.toString()));
        child.once("error", reject);
        child.once("close", (code, signal) => {
            if (code === 0) resolve();
            else {
                const detail = output.trim() || (signal ? `Stopped by ${signal}.` : `Exited with ${code}.`);
                reject(new Error(detail));
            }
        });
    });
}

export const portlessRuntime: ProxyRuntime = {
    interactive: Boolean(process.stdin.isTTY) && !process.env.CI,
    privileged: process.platform === "win32" || process.getuid?.() === 0,
    isRunning,
    isCATrusted,
    run,
};

function startLabel(config: ProxyStartConfig) {
    return `${config.tls ? "HTTPS" : "HTTP"} on port ${config.port}`;
}

/** Fail with the setup steps a non-interactive start cannot perform itself. */
async function checkUnattendedStart(dir: string, config: ProxyStartConfig, runtime: ProxyRuntime) {
    const start = proxyStartArgs(config);
    if (config.port < 1024 && !runtime.privileged) {
        throw new Error(
            [
                `[portless] The local proxy is not running. Starting it (${startLabel(config)}) needs sudo, which this non-interactive process cannot prompt for. Either:`,
                `  - start it once in a terminal: ${portlessCommand(start)}`,
                `  - keep it running across restarts: ${portlessCommand(["service", "install", ...start.slice(2)])}`,
                `  - or set PORTLESS_PORT=${UNPRIVILEGED_PORT} to use an unprivileged port; origins then include :${UNPRIVILEGED_PORT}, so update CORS allowlists.`,
            ].join("\n")
        );
    }
    if (config.tls && !(await runtime.isCATrusted(dir))) {
        throw new Error(
            [
                `[portless] The local proxy is not running, and Portless's local certificate authority is not trusted, so browsers would reject its HTTPS origins. Either:`,
                `  - trust it once in a terminal: ${portlessCommand(["trust"])}`,
                `  - or start the proxy in a terminal, which offers to trust it: ${portlessCommand(start)}`,
                `  - or set PORTLESS_HTTPS=0 to use HTTP; origins then change scheme, so update CORS allowlists.`,
            ].join("\n")
        );
    }
}

/** Reuse the shared Portless daemon, or start it with the user's persisted Portless settings. */
export async function ensureProxy(runtime: ProxyRuntime = portlessRuntime) {
    const dir = process.env.PORTLESS_STATE_DIR || join(resolveUserHome(), ".portless");
    let state = readState(dir);
    if (!state || !(await runtime.isRunning(state.port))) {
        const config = resolveStartConfig(dir);
        if (!runtime.interactive) await checkUnattendedStart(dir, config, runtime);
        const args = proxyStartArgs(config);
        // Never let an unattended start change system certificate trust.
        if (!runtime.interactive && config.tls) args.push("--skip-trust");
        try {
            await runtime.run(args, { dir, interactive: runtime.interactive });
        } catch (error) {
            // Another app may have started the shared daemon at the same time.
            state = readState(dir);
            if (!state || !(await runtime.isRunning(state.port))) {
                throw new Error(
                    `[portless] Could not start the local proxy (${startLabel(config)}). Run ${portlessCommand(args.filter((arg) => arg !== "--skip-trust"))} in a terminal to see why.`,
                    { cause: error }
                );
            }
        }
        state = readState(dir);
    }
    if (!state || !(await runtime.isRunning(state.port))) {
        throw new Error("[portless] The local proxy did not become ready.");
    }
    return { ...state, store: new RouteStore(dir) };
}

/** The daemon reloads its route cache asynchronously after a route-store write. */
export async function waitForRoute(
    proxy: Awaited<ReturnType<typeof ensureProxy>>,
    hostname: string,
    path: string
) {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
        const ready = await new Promise<boolean>((resolve) => {
            const req = (proxy.tls ? httpsRequest : request)(
                {
                    host: "127.0.0.1",
                    port: proxy.port,
                    method: "HEAD",
                    path,
                    headers: { host: `${hostname}:${proxy.port}` },
                    // The local Portless CA may not be trusted by Node's certificate store.
                    rejectUnauthorized: false,
                    agent: false,
                },
                (res) => {
                    res.resume();
                    resolve(res.statusCode === 204);
                }
            );
            req.on("error", () => resolve(false));
            req.setTimeout(500, () => req.destroy());
            req.end();
        });
        if (ready) return;
        await setTimeout(50);
    }
    throw new Error(`[portless] The proxy did not activate the route for ${hostname}.`);
}
