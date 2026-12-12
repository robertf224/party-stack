import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
    ensureProxy,
    isCATrusted,
    portlessRuntime,
    proxyStartArgs,
    resolveStartConfig,
    waitForRoute,
    type ProxyRuntime,
} from "./proxy.js";

const execFileAsync = promisify(execFile);

const dirs: string[] = [];

function stateDir(files: Record<string, string> = {}) {
    const dir = mkdtempSync(join(tmpdir(), "portless-state-test-"));
    dirs.push(dir);
    for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
    return dir;
}

function clearPortlessEnv() {
    for (const name of ["PORTLESS_HTTPS", "PORTLESS_PORT", "PORTLESS_TLD"]) vi.stubEnv(name, undefined);
}

beforeEach(clearPortlessEnv);

afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("resolveStartConfig", () => {
    it("uses Portless's defaults without persisted settings or env", () => {
        expect(resolveStartConfig(stateDir(), {})).toEqual({ port: 443, tls: true });
        expect(resolveStartConfig(stateDir(), { PORTLESS_HTTPS: "0" })).toEqual({ port: 80, tls: false });
        expect(resolveStartConfig(stateDir(), { PORTLESS_HTTPS: "false" })).toEqual({ port: 80, tls: false });
    });

    it("reuses the most recent proxy run's scheme, port and TLDs", () => {
        expect(resolveStartConfig(stateDir({ "proxy.port": "1355\n" }), {})).toEqual({
            port: 1355,
            tls: false,
        });
        expect(
            resolveStartConfig(
                stateDir({ "proxy.port": "443", "proxy.tls": "1", "proxy.tlds": "test\nlocalhost\n" }),
                {}
            )
        ).toEqual({ port: 443, tls: true, tlds: ["test", "localhost"] });
        expect(
            resolveStartConfig(stateDir({ "proxy.port": "8443", "proxy.tls": "1", "proxy.tld": "test" }), {})
        ).toEqual({ port: 8443, tls: true, tlds: ["test"] });
    });

    it("ignores settings markers without a persisted proxy port", () => {
        expect(resolveStartConfig(stateDir({ "proxy.tld": "test" }), {})).toEqual({ port: 443, tls: true });
    });

    it("lets explicit env override persisted settings", () => {
        const dir = stateDir({ "proxy.port": "1355", "proxy.tld": "test" });
        expect(resolveStartConfig(dir, { PORTLESS_HTTPS: "1" })).toEqual({
            port: 1355,
            tls: true,
            tlds: ["test"],
        });
        expect(resolveStartConfig(dir, { PORTLESS_PORT: "8443", PORTLESS_HTTPS: "1" })).toEqual({
            port: 8443,
            tls: true,
            tlds: ["test"],
        });
        // An env TLD list reaches the CLI through its inherited environment.
        expect(resolveStartConfig(dir, { PORTLESS_TLD: "localhost" })).toEqual({ port: 1355, tls: false });
        expect(resolveStartConfig(stateDir(), { PORTLESS_PORT: "443", PORTLESS_HTTPS: "0" })).toEqual({
            port: 443,
            tls: false,
        });
    });

    it("rejects invalid ports", () => {
        expect(() => resolveStartConfig(stateDir(), { PORTLESS_PORT: "70000" })).toThrow(/PORTLESS_PORT/);
        expect(() => resolveStartConfig(stateDir(), { PORTLESS_PORT: "http" })).toThrow(/PORTLESS_PORT/);
    });

    it("pins every setting in the start command", () => {
        expect(proxyStartArgs({ port: 443, tls: true })).toEqual([
            "proxy",
            "start",
            "--port",
            "443",
            "--https",
        ]);
        expect(proxyStartArgs({ port: 1355, tls: false, tlds: ["test", "localhost"] })).toEqual([
            "proxy",
            "start",
            "--port",
            "1355",
            "--no-tls",
            "--tld",
            "test",
            "--tld",
            "localhost",
        ]);
    });
});

describe("isCATrusted", () => {
    it("accepts Portless's trust marker for the current CA", async () => {
        const ca = "-----BEGIN CERTIFICATE-----\nnot a real certificate\n-----END CERTIFICATE-----\n";
        const fingerprint = createHash("sha256").update(ca).digest("hex");
        expect(await isCATrusted(stateDir({ "ca.pem": ca, "ca.trusted": `${fingerprint}\n` }))).toBe(true);
        expect(await isCATrusted(stateDir())).toBe(false);
        // A marker for a replaced CA no longer applies.
        expect(await isCATrusted(stateDir({ "ca.pem": ca, "ca.trusted": "0".repeat(64) }))).toBe(false);
    });
});

describe("ensureProxy", () => {
    /** A fake daemon: `run` writes Portless's state files and marks the port live. */
    function runtime(overrides: Partial<Pick<ProxyRuntime, "interactive" | "privileged">> = {}) {
        const live = new Set<number>();
        const fake = {
            interactive: false,
            privileged: false,
            isRunning: vi.fn<ProxyRuntime["isRunning"]>(async (port) => live.has(port)),
            isCATrusted: vi.fn<ProxyRuntime["isCATrusted"]>(async () => true),
            run: vi.fn<ProxyRuntime["run"]>(async (args, { dir }) => {
                const port = Number(args[args.indexOf("--port") + 1]);
                writeFileSync(join(dir, "proxy.port"), String(port));
                if (args.includes("--https")) writeFileSync(join(dir, "proxy.tls"), "1");
                live.add(port);
            }),
            ...overrides,
        };
        return { fake, live };
    }

    async function rejection(promise: Promise<unknown>): Promise<Error> {
        const error = await promise.then(
            () => undefined,
            (error: unknown) => error
        );
        if (!(error instanceof Error)) throw new Error("Expected a rejection with an Error");
        return error;
    }

    function useState(files: Record<string, string> = {}) {
        const dir = stateDir(files);
        vi.stubEnv("PORTLESS_STATE_DIR", dir);
        return dir;
    }

    it("reuses a live proxy without starting or checking setup", async () => {
        const dir = useState({ "proxy.port": "443", "proxy.tls": "1", "proxy.tld": "test" });
        const { fake, live } = runtime();
        live.add(443);
        const proxy = await ensureProxy(fake);
        expect(proxy).toMatchObject({ port: 443, tls: true, tld: "test" });
        expect(proxy.store.dir).toBe(dir);
        expect(fake.run).not.toHaveBeenCalled();
        expect(fake.isCATrusted).not.toHaveBeenCalled();
    });

    it("reuses a live proxy even when env asks for other settings", async () => {
        useState({ "proxy.port": "1355" });
        vi.stubEnv("PORTLESS_HTTPS", "1");
        vi.stubEnv("PORTLESS_PORT", "8443");
        const { fake, live } = runtime();
        live.add(1355);
        expect(await ensureProxy(fake)).toMatchObject({ port: 1355, tls: false });
        expect(fake.run).not.toHaveBeenCalled();
    });

    it("restarts a stopped proxy with its persisted HTTPS settings", async () => {
        const dir = useState({ "proxy.port": "8443", "proxy.tls": "1", "proxy.tld": "test" });
        const { fake } = runtime();
        expect(await ensureProxy(fake)).toMatchObject({ port: 8443, tls: true, tld: "test" });
        expect(fake.isCATrusted).toHaveBeenCalledWith(dir);
        expect(fake.run).toHaveBeenCalledWith(
            ["proxy", "start", "--port", "8443", "--https", "--tld", "test", "--skip-trust"],
            { dir, interactive: false }
        );
    });

    it("keeps an existing HTTP setup on HTTP", async () => {
        useState({ "proxy.port": "1355" });
        const { fake } = runtime();
        expect(await ensureProxy(fake)).toMatchObject({ port: 1355, tls: false, tld: "localhost" });
        expect(fake.run.mock.calls[0]![0]).toEqual(["proxy", "start", "--port", "1355", "--no-tls"]);
        expect(fake.isCATrusted).not.toHaveBeenCalled();
    });

    it("starts with env overrides over persisted settings", async () => {
        useState({ "proxy.port": "1355" });
        vi.stubEnv("PORTLESS_HTTPS", "1");
        vi.stubEnv("PORTLESS_PORT", "8443");
        const { fake } = runtime();
        expect(await ensureProxy(fake)).toMatchObject({ port: 8443, tls: true });
        expect(fake.run.mock.calls[0]![0]).toEqual([
            "proxy",
            "start",
            "--port",
            "8443",
            "--https",
            "--skip-trust",
        ]);
    });

    it("explains how to start a privileged proxy instead of falling back to another port", async () => {
        useState();
        const { fake } = runtime();
        const error = await rejection(ensureProxy(fake));
        expect(error.message).toContain("HTTPS on port 443");
        expect(error.message).toMatch(/npx portless@[\d.]+ proxy start --port 443 --https/);
        expect(error.message).toContain("service install --port 443 --https");
        expect(error.message).toContain("PORTLESS_PORT=1355");
        expect(fake.run).not.toHaveBeenCalled();
    });

    it("starts a privileged proxy when this process may bind it", async () => {
        useState();
        const { fake } = runtime({ privileged: true });
        expect(await ensureProxy(fake)).toMatchObject({ port: 443, tls: true });
    });

    it("explains how to trust the CA instead of serving untrusted HTTPS", async () => {
        useState({ "proxy.port": "8443", "proxy.tls": "1" });
        const { fake } = runtime();
        fake.isCATrusted.mockResolvedValue(false);
        await expect(ensureProxy(fake)).rejects.toThrow(/npx portless@[\d.]+ trust[\s\S]*PORTLESS_HTTPS=0/);
        expect(fake.run).not.toHaveBeenCalled();
    });

    it("lets Portless prompt for sudo and trust on an interactive terminal", async () => {
        const dir = useState();
        const { fake } = runtime({ interactive: true });
        expect(await ensureProxy(fake)).toMatchObject({ port: 443, tls: true });
        expect(fake.isCATrusted).not.toHaveBeenCalled();
        expect(fake.run).toHaveBeenCalledWith(["proxy", "start", "--port", "443", "--https"], {
            dir,
            interactive: true,
        });
    });

    it("reports a failed start with its cause and a command to retry", async () => {
        useState({ "proxy.port": "8443", "proxy.tls": "1" });
        const cause = new Error("EACCES");
        const { fake } = runtime();
        fake.run.mockRejectedValue(cause);
        const error = await rejection(ensureProxy(fake));
        expect(error.message).toMatch(
            /Could not start the local proxy \(HTTPS on port 8443\)\. Run npx portless@[\d.]+ proxy start --port 8443 --https in a terminal/
        );
        expect(error.cause).toBe(cause);
    });

    it("fails when the started proxy never answers", async () => {
        useState({ "proxy.port": "1355" });
        const { fake } = runtime();
        fake.run.mockResolvedValue(undefined);
        await expect(ensureProxy(fake)).rejects.toThrow(/did not become ready/);
    });

    it("uses a proxy another app started concurrently", async () => {
        const dir = useState({ "proxy.port": "1355" });
        const { fake, live } = runtime();
        // The other app wins the race; this start fails because the port is taken.
        fake.run.mockImplementationOnce(async () => {
            writeFileSync(join(dir, "proxy.port"), "1355");
            live.add(1355);
            throw new Error("EADDRINUSE");
        });
        expect(await ensureProxy(fake)).toMatchObject({ port: 1355, tls: false });
    });

    it("lets concurrent dev servers share one start", async () => {
        const dir = useState({ "proxy.port": "1355" });
        const { fake, live } = runtime();
        let release!: () => void;
        const started = new Promise<void>((resolve) => (release = resolve));
        fake.run.mockImplementation(async () => {
            if (fake.run.mock.calls.length === 1) {
                await started;
                live.add(1355);
            } else {
                // The second start sees the first daemon binding the port.
                release();
                await new Promise((resolve) => setImmediate(resolve));
                throw new Error("EADDRINUSE");
            }
        });
        const proxies = await Promise.all([ensureProxy(fake), ensureProxy(fake)]);
        expect(proxies.map(({ port, tls }) => ({ port, tls }))).toEqual([
            { port: 1355, tls: false },
            { port: 1355, tls: false },
        ]);
        expect(fake.run).toHaveBeenCalledTimes(2);
        expect(readFileSync(join(dir, "proxy.port"), "utf8")).toBe("1355");
    });
});

async function freePort() {
    const probe = createServer();
    await new Promise<void>((resolve, reject) => {
        probe.once("error", reject);
        probe.listen(0, "127.0.0.1", resolve);
    });
    const address = probe.address();
    if (!address || typeof address === "string") throw new Error("No probe port");
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    return address.port;
}

async function stopProxy(dir: string, port: number) {
    const cli = join(dirname(fileURLToPath(import.meta.resolve("portless"))), "cli.js");
    const env: NodeJS.ProcessEnv = { ...process.env, PORTLESS_STATE_DIR: dir };
    delete env.npm_command;
    delete env.PNPM_SCRIPT_SRC_DIR;
    await execFileAsync(process.execPath, [cli, "proxy", "stop", "--port", String(port)], {
        env,
        timeout: 10_000,
    });
}

function stubIsolatedProxyEnv(dir: string, port: number) {
    vi.stubEnv("PORTLESS_STATE_DIR", dir);
    vi.stubEnv("PORTLESS_PORT", String(port));
    vi.stubEnv("PORTLESS_LAN", "0");
    vi.stubEnv("PORTLESS_SYNC_HOSTS", "0");
}

it("starts the installed Portless daemon and reuses it without a global CLI", async () => {
    const dir = mkdtempSync(join(tmpdir(), "portless-daemon-test-"));
    const port = await freePort();
    stubIsolatedProxyEnv(dir, port);
    vi.stubEnv("PORTLESS_HTTPS", "0");
    vi.stubEnv("npm_command", "exec");
    vi.stubEnv("PNPM_SCRIPT_SRC_DIR", dir);
    vi.stubEnv("npm_lifecycle_event", "");
    try {
        // Reproduce an app launched via pnpm exec with no direct Portless dependency.
        writeFileSync(join(dir, "index.html"), "<h1>Ready</h1>");
        const entry = new URL("../lib/index.js", import.meta.url).href;
        const viteEntry = import.meta.resolve("vite");
        const { stdout } = await execFileAsync(
            process.execPath,
            [
                "--input-type=module",
                "-e",
                `import { worktreeDev } from ${JSON.stringify(entry)};
                 import { createServer } from ${JSON.stringify(viteEntry)};
                 import { request } from "node:http";
                 const dev = await createServer({ configFile: false, plugins: [worktreeDev({ name: "ready" })] });
                 try {
                     await dev.listen();
                     const status = await new Promise((resolve, reject) => {
                         const req = request({ host: "127.0.0.1", port: ${port},
                             headers: { host: "ready.localhost:${port}" }
                         }, response => {
                             response.resume();
                             response.on("end", () => resolve(response.statusCode));
                         });
                         req.on("error", reject);
                         req.end();
                     });
                     console.log(JSON.stringify({ status }));
                 } finally { await dev.close(); }`,
            ],
            {
                cwd: dir,
                env: process.env,
                timeout: 20_000,
            }
        );
        expect(stdout).toContain('"status":200');
        const proxy = await ensureProxy();
        expect(proxy).toMatchObject({ port, tld: "localhost", tls: false });
        expect(proxy.store.dir).toBe(dir);
        expect(proxy.store.loadRoutes()).toEqual([]);
        const pid = readFileSync(join(dir, "proxy.pid"), "utf8");
        expect(await ensureProxy()).toMatchObject({ port, tls: false });
        expect(readFileSync(join(dir, "proxy.pid"), "utf8")).toBe(pid);
    } finally {
        await stopProxy(dir, port);
        rmSync(dir, { recursive: true, force: true });
    }
}, 30_000);

it("starts an HTTPS proxy without changing certificate trust", async () => {
    const dir = mkdtempSync(join(tmpdir(), "portless-https-test-"));
    const port = await freePort();
    stubIsolatedProxyEnv(dir, port);
    const app = createHttpServer((_req, res) => {
        res.statusCode = 204;
        res.end();
    });
    await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
    const address = app.address();
    if (!address || typeof address === "string") throw new Error("No app port");
    try {
        // A fresh state dir's CA is untrusted; stand in for a CA the user trusted.
        const proxy = await ensureProxy({
            ...portlessRuntime,
            interactive: false,
            isCATrusted: async () => true,
        });
        expect(proxy).toMatchObject({ port, tld: "localhost", tls: true });
        expect(existsSync(join(dir, "ca.pem"))).toBe(true);
        expect(existsSync(join(dir, "ca.trusted"))).toBe(false);
        proxy.store.addRoute("secure.localhost", address.port, process.pid);
        await waitForRoute(proxy, "secure.localhost", "/");
        // The next app reuses the HTTPS proxy without starting another.
        const pid = readFileSync(join(dir, "proxy.pid"), "utf8");
        expect(await ensureProxy()).toMatchObject({ port, tls: true });
        expect(readFileSync(join(dir, "proxy.pid"), "utf8")).toBe(pid);
    } finally {
        await new Promise<void>((resolve) => app.close(() => resolve()));
        await stopProxy(dir, port);
        rmSync(dir, { recursive: true, force: true });
    }
}, 30_000);
