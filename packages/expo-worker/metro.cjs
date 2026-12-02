const fs = require("node:fs");
const { createHash } = require("node:crypto");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { withWorkers } = require("@ammarahmed/react-native-workers/metro");

// Embed the worker source in the platform's own Metro bundle. Expo Updates then
// selects (and rolls back) both entry points as one content-addressed asset.
module.exports = function withExpoWorker(config, { root, entry, sourceModule }) {
    const exporting = process.argv.includes("export") || process.argv.includes("export:embed");
    const child = process.env.PARTY_STACK_BUNDLE_WORKER === "1";
    const platforms = process.argv.flatMap((arg, i, args) => (arg === "--platform" ? [args[i + 1]] : []));
    const generated = path.join(root, ".expo", "worker");
    const sources = new Map();
    if (exporting && !child) {
        fs.mkdirSync(generated, { recursive: true });
        const expo = require.resolve("expo/bin/cli", { paths: [root] });
        for (const os of ["ios", "android"]) {
            if (platforms.length && !platforms.includes("all") && !platforms.includes(os)) continue;
            const output = path.join(generated, os + "-" + process.pid);
            execFileSync(
                process.execPath,
                [
                    expo,
                    "export:embed",
                    "--platform",
                    os,
                    "--entry-file",
                    entry,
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
            const file = path.join(generated, os + "-" + hash + ".js");
            fs.writeFileSync(output + ".js", "module.exports = " + JSON.stringify(code) + ";\n");
            fs.renameSync(output + ".js", file);
            fs.unlinkSync(output);
            sources.set(os, file);
        }
    }

    const workers = withWorkers(config, { webGlobals: false });
    const prelude = workers.serializer.getModulesRunBeforeMainModule;
    workers.serializer.getModulesRunBeforeMainModule = (file) =>
        child || /\.worker\.[cm]?[jt]sx?$/.test(file) ? [] : prelude(file);
    const previous = workers.resolver.resolveRequest;
    workers.resolver.resolveRequest = (context, name, platform) => {
        if (name === sourceModule) {
            if (exporting && !child && platform !== "web" && !sources.has(platform)) {
                throw new Error("Missing bundled worker for " + platform);
            }
            return { type: "sourceFile", filePath: sources.get(platform) || require.resolve("./empty.cjs") };
        }
        if (child)
            context = {
                ...context,
                customResolverOptions: { ...context.customResolverOptions, rnworkers: "1" },
            };
        if (
            context.customResolverOptions?.rnworkers &&
            name.endsWith("/Expo.fx") &&
            context.originModulePath.includes("/expo/src/")
        ) {
            // Expo.fx installs foreground error handling and initializes a React root.
            return { type: "sourceFile", filePath: require.resolve("./empty.cjs") };
        }
        if (
            context.customResolverOptions?.rnworkers &&
            name === "./NativeModulesProxy" &&
            context.originModulePath.includes("/expo-modules-core/")
        ) {
            // Workers have Expo JSI modules and no legacy unimodule registry.
            return { type: "sourceFile", filePath: require.resolve("./empty.cjs") };
        }
        return previous(context, name, platform);
    };
    return workers;
};
