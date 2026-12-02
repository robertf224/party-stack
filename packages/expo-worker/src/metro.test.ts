import { createRequire } from "node:module";
import path from "node:path";
import { expect, it, vi } from "vite-plus/test";

const require = createRequire(import.meta.url);

it("composes the app resolver and isolates the worker graph and startup modules", () => {
    const appResult = { type: "sourceFile", filePath: "/app/resolved.js" };
    const resolveRequest = vi.fn(() => appResult);
    const prelude = vi.fn(() => ["/app/foreground.js"]);
    const root = process.cwd();
    const metro = require("../metro.cjs")(
        { resolver: { resolveRequest }, serializer: { getModulesRunBeforeMainModule: prelude } },
        { root, entry: "child.ts", sourceModule: "example:child" }
    );
    const host = { originModulePath: path.join(root, "index.js") };
    const worker = { ...host, customResolverOptions: { partyStackWorker: "1" } };
    expect(metro.resolver.resolveRequest(host, "react-native", "ios")).toBe(appResult);
    expect(metro.resolver.resolveRequest(worker, "react-native", "android").filePath).toBe(
        require.resolve("../native-worker.cjs")
    );
    expect(metro.resolver.resolveRequest(worker, "example:child", "ios").filePath).toBe(
        require.resolve("../empty.cjs")
    );
    expect(metro.resolver.resolveRequest(worker, "other", "ios")).toBe(appResult);
    expect(resolveRequest).toHaveBeenCalledTimes(2);
    expect(metro.serializer.getModulesRunBeforeMainModule(path.join(root, "child.ts"))).toEqual([]);
    expect(metro.serializer.getModulesRunBeforeMainModule("/app/fixture.worker.js")).toEqual([]);
    expect(metro.serializer.getModulesRunBeforeMainModule(host.originModulePath)).toEqual([
        "/app/foreground.js",
    ]);
});
