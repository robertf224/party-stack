import { readFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { buildModule } from "@party-stack/ontology-storage/module";
import { Effect } from "effect";
import { build } from "esbuild";
import { createJiti } from "jiti";
import { Node, Project, SyntaxKind, VariableDeclarationKind } from "ts-morph";
import type { FunctionSource, OntologyModule } from "@party-stack/ontology-spec";
import type { SourceFile } from "ts-morph";

// Resolve the literal backing a named/default module. Do not stringify runtime closures:
// that loses imports and can capture build-machine values in a release.
function literal(source: SourceFile, node: Node | undefined) {
    const seen = new Set<Node>();
    while (node && !seen.has(node)) {
        seen.add(node);
        if (Node.isObjectLiteralExpression(node)) return node;
        if (Node.isIdentifier(node)) node = source.getVariableDeclaration(node.getText())?.getInitializer();
        else if (Node.isCallExpression(node) && node.getExpression().getText() === "defineModule")
            node = node.getArguments()[0];
        else if (
            Node.isSatisfiesExpression(node) ||
            Node.isAsExpression(node) ||
            Node.isParenthesizedExpression(node)
        )
            node = node.getExpression();
        else break;
    }
    throw new Error(
        "Inline functions require a default module object with a statically declared functions record."
    );
}
function initializer(node: Node | undefined) {
    if (Node.isPropertyAssignment(node)) return node.getInitializer();
    if (Node.isShorthandPropertyAssignment(node)) return node.getNameNode();
    return;
}
function entries(path: string, text: string) {
    const project = new Project({
        useInMemoryFileSystem: true,
        compilerOptions: { noLib: true, noResolve: true },
    });
    const source = project.createSourceFile(basename(path), text);
    const module = literal(
        source,
        source
            .getExportAssignments()
            .find((item) => !item.isExportEquals())
            ?.getExpression()
    );
    const functions = literal(source, initializer(module.getProperty("functions")));
    for (const record of [module, functions]) {
        const names = new Set<string>();
        for (const property of record.getProperties()) {
            if (!Node.isPropertyAssignment(property) && !Node.isShorthandPropertyAssignment(property))
                throw new Error("Use static properties when bundling inline functions.");
            const key = property.getNameNode();
            if (!Node.isIdentifier(key) && !Node.isStringLiteral(key))
                throw new Error("Cannot statically bundle computed keys.");
            const name = Node.isIdentifier(key) ? key.getText() : key.getLiteralText();
            if (names.has(name)) throw new Error("Duplicate module property " + name);
            names.add(name);
        }
    }
    return (name: string) => {
        const property = functions.getProperties().find((p) => {
            if (!Node.isPropertyAssignment(p) && !Node.isShorthandPropertyAssignment(p)) return false;
            const key = p.getNameNode();
            return (Node.isStringLiteral(key) ? key.getLiteralText() : key.getText()) === name;
        });
        const root = initializer(property);
        if (
            !root ||
            !(Node.isIdentifier(root) || Node.isArrowFunction(root) || Node.isFunctionExpression(root))
        )
            throw new Error("Use an inline arrow or a named handler for " + name);
        const captures = new Map<number, string>();
        const inspect = (node: Node) => {
            const visit = (ref: Node) => {
                if (
                    Node.isMetaProperty(ref) ||
                    (Node.isCallExpression(ref) && ref.getExpression().getKind() === SyntaxKind.ImportKeyword)
                )
                    throw new Error("Use static imports in bundled functions.");
                if (!Node.isIdentifier(ref)) return;
                const parent = ref.getParent();
                const symbol = Node.isShorthandPropertyAssignment(parent)
                    ? project.getTypeChecker().getShorthandAssignmentValueSymbol(parent)
                    : ref.getSymbol();
                for (const declaration of symbol?.getDeclarations() ?? []) {
                    const stmt =
                        declaration.getParent() === source
                            ? declaration
                            : declaration.getAncestors().find((a) => a.getParent() === source);
                    if (!stmt) continue;
                    if (
                        Node.isClassDeclaration(stmt) ||
                        Node.isEnumDeclaration(stmt) ||
                        (Node.isBindingElement(declaration) &&
                            declaration
                                .getFirstAncestorByKind(SyntaxKind.VariableDeclaration)
                                ?.getVariableStatement() === stmt)
                    )
                        throw new Error("Only top-level constants, functions and imports can be captured.");
                    if (Node.isImportDeclaration(stmt)) {
                        captures.set(stmt.getStart(), stmt.getText());
                        continue;
                    }
                    if (Node.isFunctionDeclaration(declaration) && declaration.getParent() === source) {
                        if (captures.has(declaration.getStart())) continue;
                        captures.set(declaration.getStart(), declaration.getText().replace(/^export\s+/, ""));
                        inspect(declaration);
                    }
                    if (
                        Node.isVariableDeclaration(declaration) &&
                        Node.isVariableStatement(stmt) &&
                        declaration.getVariableStatement() === stmt
                    ) {
                        if (captures.has(declaration.getStart())) continue;
                        if (
                            stmt.getDeclarationKind() !== VariableDeclarationKind.Const ||
                            !Node.isIdentifier(declaration.getNameNode()) ||
                            !declaration.getInitializer()
                        )
                            throw new Error(
                                "Only top-level constants, functions and imports can be captured."
                            );
                        if (
                            declaration.getStart() <= root.getStart() &&
                            root.getEnd() <= declaration.getEnd()
                        )
                            throw new Error("An inline handler cannot capture its enclosing module.");
                        captures.set(declaration.getStart(), "const " + declaration.getText() + ";");
                        inspect(declaration);
                    }
                }
            };
            visit(node);
            node.forEachDescendant(visit);
        };
        inspect(root);
        return [...captures]
            .sort(([a], [b]) => a - b)
            .map(([, code]) => code)
            .concat("export default (" + root.getText() + ");")
            .join("\n");
    };
}

const buildError = (cause: unknown) =>
    cause instanceof Error ? cause : new Error("Module build failed", { cause });

/** Build a trusted local TypeScript entry point. Each inline function is its own
 * dependency graph. A replica needs only the resulting manifest. */
export const bundleModule = Effect.fn("Module.bundle")(function* (entry: string) {
    const path = resolve(entry);
    const input = yield* Effect.tryPromise({
        catch: buildError,
        try: async () => {
            const { default: mod } = await createJiti(import.meta.url, { moduleCache: false }).import<{
                default?: OntologyModule;
            }>(path);
            if (!mod) throw new Error("Expected a default export from " + path);
            return mod;
        },
    });
    if (!Object.values(input.functions ?? {}).some((value) => typeof value === "function"))
        return yield* Effect.try({ try: () => buildModule(input), catch: buildError });
    const sources: Record<string, FunctionSource> = Object.create(null);
    let select: ReturnType<typeof entries> | undefined;
    for (const [name, value] of Object.entries(input.functions ?? {})) {
        if (typeof value !== "function") {
            sources[name] = value;
            continue;
        }
        const source = yield* Effect.tryPromise({
            catch: buildError,
            try: async () => {
                select ??= entries(path, await readFile(path, "utf8"));
                const result = await build({
                    stdin: {
                        contents: select(name),
                        sourcefile: basename(path),
                        loader: "ts",
                        resolveDir: dirname(path),
                    },
                    absWorkingDir: dirname(path),
                    platform: "neutral",
                    target: "es2022",
                    format: "esm",
                    bundle: true,
                    write: false,
                    metafile: true,
                    minifyWhitespace: true,
                    logLevel: "silent",
                });
                const [output] = result.outputFiles;
                if (
                    result.outputFiles.length !== 1 ||
                    !output ||
                    Object.values(result.metafile.outputs).some((file) => file.imports.length)
                )
                    throw new Error("Expected one self-contained module for " + name);
                return output.text;
            },
        });
        sources[name] = { javascript: source, export: "default" };
    }
    return yield* Effect.try({ try: () => buildModule({ ...input, functions: sources }), catch: buildError });
});
