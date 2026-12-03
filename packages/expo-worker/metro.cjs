const fs = require("node:fs");
const { createHash } = require("node:crypto");
const path = require("node:path");
const { createRequire } = require("node:module");
const { execFileSync } = require("node:child_process");

// Embed the worker source in the platform's own Metro bundle. Expo Updates then
// selects (and rolls back) both entry points as one content-addressed asset.
module.exports = function withExpoWorker(config, { root = config.projectRoot, entry, sourceModule } = {}) {
    const exporting = process.argv.includes("export") || process.argv.includes("export:embed");
    const child = process.env.PARTY_STACK_BUNDLE_WORKER === "1";
    const generated = path.join(root, ".expo", "worker");
    const sources = new Map();
    const entries = new Set(entry ? [path.resolve(root, entry)] : []);
    let bundler;
    function embedded(filePath, os) {
        if (child || !exporting || os === "web") return require.resolve("./empty.cjs");
        const key = os + ":" + filePath;
        if (sources.has(key)) return sources.get(key);
        fs.mkdirSync(generated, { recursive: true });
        const expo = require.resolve("expo/bin/cli", { paths: [root] });
        const output = path.join(generated, os + "-" + process.pid);
        execFileSync(
            process.execPath,
            [
                expo,
                "export:embed",
                "--platform",
                os,
                "--entry-file",
                filePath,
                "--dev",
                "false",
                "--max-workers",
                "3",
                "--bundle-output",
                output,
            ],
            {
                cwd: root,
                stdio: "inherit",
                env: { ...process.env, PARTY_STACK_BUNDLE_WORKER: "1" },
            }
        );
        const code = fs.readFileSync(output, "utf8");
        const hash = createHash("sha256").update(code).digest("hex");
        fs.unlinkSync(output);
        // An export snapshots the filesystem before it resolves the app graph. Register
        // newly discovered worker bundles with the same virtual module store Expo uses.
        const file = "\0party-stack-worker:" + os + ":" + hash;
        bundler.setVirtualModule(file, "module.exports = " + JSON.stringify(code) + ";");
        sources.set(key, file);
        return file;
    }

    const prelude = config.serializer?.getModulesRunBeforeMainModule;
    const serializer = {
        ...config.serializer,
        getModulesRunBeforeMainModule: (file) =>
            child || /\.worker\.[cm]?[jt]sx?$/.test(file) || entries.has(path.resolve(file))
                ? []
                : (prelude?.(file) ?? []),
    };
    const previous = config.resolver?.resolveRequest;
    const resolveRequest = (context, name, platform) => {
        const prefix = "party-stack-worker:";
        if (name.startsWith(prefix) || name === sourceModule) {
            const file =
                name === sourceModule
                    ? path.resolve(root, entry)
                    : path.resolve(path.dirname(context.originModulePath), name.slice(prefix.length));
            entries.add(file);
            return { type: "sourceFile", filePath: embedded(file, platform) };
        }
        if (child)
            context = {
                ...context,
                customResolverOptions: { ...context.customResolverOptions, partyStackWorker: "1" },
            };
        if (
            context.customResolverOptions?.partyStackWorker &&
            ["react-native", "react-native/index", "react-native/index.js"].includes(name)
        ) {
            return { type: "sourceFile", filePath: require.resolve("./native-worker.cjs") };
        }
        if (
            context.customResolverOptions?.partyStackWorker &&
            name.endsWith("/Expo.fx") &&
            context.originModulePath.includes("/expo/src/")
        ) {
            // Expo.fx installs foreground error handling and initializes a React root.
            return { type: "sourceFile", filePath: require.resolve("./empty.cjs") };
        }
        if (
            context.customResolverOptions?.partyStackWorker &&
            name === "./NativeModulesProxy" &&
            context.originModulePath.includes("/expo-modules-core/")
        ) {
            // Workers have Expo JSI modules and no legacy unimodule registry.
            return { type: "sourceFile", filePath: require.resolve("./empty.cjs") };
        }
        return (previous ?? context.resolveRequest)(context, name, platform);
    };
    const server = { ...config.server };
    if (exporting && !child) {
        server.enhanceMiddleware = (middleware, metro) => {
            const fromExpo = createRequire(require.resolve("expo/package.json", { paths: [root] }));
            const { getMetroBundlerWithVirtualModules } = fromExpo(
                "@expo/cli/build/src/start/server/metro/metroVirtualModules"
            );
            bundler = getMetroBundlerWithVirtualModules(metro.getBundler().getBundler());
            return config.server?.enhanceMiddleware?.(middleware, metro) ?? middleware;
        };
    }
    return { ...config, server, serializer, resolver: { ...config.resolver, resolveRequest } };
};
