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

it("compiles only imported ExpoWorker constructors and resolves their literal relative entries", () => {
    const { transformSync } = require("@babel/core");
    const filename = path.join(process.cwd(), "src", "screens", "example.ts");
    function transform(body: string) {
        return transformSync(
            'import { ExpoWorker as NativeWorker } from "@party-stack/expo-worker";\n' + body,
            { filename, configFile: false, babelrc: false, plugins: [require("../babel.cjs")] }
        ).code;
    }
    const compiled = transform(
        'new NativeWorker(new URL("../issues.worker.ts", import.meta.url), { name: "issues" })'
    );
    expect(compiled).toContain("party-stack-worker:../issues.worker.ts");
    expect(compiled).toContain("/src/issues.worker.bundle");
    expect(compiled).not.toContain("import.meta");
    expect(
        transform(
            'function demo(NativeWorker) {return new NativeWorker(new URL("./x.ts", import.meta.url));}'
        )
    ).toContain("import.meta");
    expect(() => transform("new NativeWorker(new URL(variable, import.meta.url))")).toThrow(
        /literal relative/
    );
});

it("discovers multiple constructor entries without a Metro entry list", () => {
    const root = process.cwd();
    const metro = require("../metro.cjs")({ projectRoot: root });
    const host = { originModulePath: path.join(root, "screens", "view.ts") };
    for (const name of ["one.ts", "two.ts"]) {
        expect(metro.resolver.resolveRequest(host, "party-stack-worker:../" + name, "ios").filePath).toBe(
            require.resolve("../empty.cjs")
        );
        expect(metro.serializer.getModulesRunBeforeMainModule(path.join(root, name))).toEqual([]);
    }
});
