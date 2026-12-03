const path = require("node:path");
const { getMetroServerRoot } = require("expo/config/paths");

// Run before Expo rewrites import.meta or lowers the ES module imports.
module.exports = function expoWorkerUrls({ types: t }) {
    return {
        name: "party-stack-expo-worker-urls",
        visitor: {
            Program(program, state) {
                program.traverse({
                    NewExpression(call) {
                        if (!call.get("callee").referencesImport("@party-stack/expo-worker", "ExpoWorker"))
                            return;
                        const url = call.get("arguments.0");
                        if (!url.isNewExpression() || !url.get("callee").isIdentifier({ name: "URL" }))
                            return;
                        const [entry, base] = url.node.arguments;
                        if (
                            !t.isStringLiteral(entry) ||
                            !/^\.\.?\//.test(entry.value) ||
                            !t.isMemberExpression(base) ||
                            base.computed ||
                            !t.isIdentifier(base.property, { name: "url" }) ||
                            !t.isMetaProperty(base.object) ||
                            base.object.meta.name !== "import" ||
                            base.object.property.name !== "meta"
                        ) {
                            throw url.buildCodeFrameError(
                                "Use a literal relative worker entry and import.meta.url."
                            );
                        }
                        const serverRoot = getMetroServerRoot(state.file.opts.cwd);
                        const file = path.resolve(path.dirname(state.filename), entry.value);
                        const relative = path
                            .relative(serverRoot, file)
                            .split(path.sep)
                            .map(encodeURIComponent)
                            .join("/");
                        const bundle = "/" + relative.replace(/\.[cm]?[jt]sx?$/, "") + ".bundle";
                        const embedded = t.callExpression(t.identifier("require"), [
                            t.stringLiteral("party-stack-worker:" + entry.value),
                        ]);
                        const worker = t.callExpression(t.identifier("require"), [
                            t.stringLiteral("@party-stack/expo-worker"),
                        ]);
                        url.replaceWith(
                            t.callExpression(t.memberExpression(worker, t.identifier("expoWorkerSource")), [
                                t.stringLiteral(bundle),
                                t.arrowFunctionExpression([], embedded),
                            ])
                        );
                    },
                });
            },
        },
    };
};
