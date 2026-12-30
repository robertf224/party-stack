import { readFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import {
    build as link,
    buildModule,
    wasmLibrary,
    type ModuleLock,
} from "@party-stack/ontology-storage/module";
import { Effect } from "effect";
import { build, type Plugin } from "esbuild";
import { createJiti } from "jiti";
import { Node, Project, SyntaxKind, VariableDeclarationKind } from "ts-morph";
import type {
    ActionSource,
    FunctionSource,
    ModuleNode,
    ModuleBinding,
    InlineActionSource,
} from "@party-stack/ontology-spec";
import type { SourceFile } from "ts-morph";

// Resolve the literal backing a named/default module. Do not stringify runtime closures:
// that loses imports and can capture build-machine values in a release.
function literal(source: SourceFile, node: Node | undefined) {
    const seen = new Set<Node>();
    while (node && !seen.has(node)) {
        seen.add(node);
        if (Node.isObjectLiteralExpression(node)) return node;
        if (Node.isIdentifier(node)) node = source.getVariableDeclaration(node.getText())?.getInitializer();
        else if (
            Node.isCallExpression(node) &&
            ["implementation", "owned", "provide"].includes(node.getExpression().getText())
        )
            node = node.getArguments()[node.getExpression().getText() === "implementation" ? 1 : 0];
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
/** A lexical callback is evaluated only by trusted module construction.
 * Locate its single static return without including assembly code in a handler. */
function bindingLiteral(source: SourceFile, input: Node | undefined) {
    if (!Node.isArrowFunction(input) && !Node.isFunctionExpression(input)) return literal(source, input);
    const body = input.getBody();
    if (!Node.isBlock(body)) return literal(source, body);
    const statements = body.getStatements();
    const last = statements.pop();
    if (
        !Node.isReturnStatement(last) ||
        statements.some(
            (s) => !Node.isVariableStatement(s) || s.getDeclarationKind() !== VariableDeclarationKind.Const
        )
    )
        throw new Error("Use a static return in a lexical assembly with inline functions.");
    return literal(source, last.getExpression());
}
/** Resolve a handler through a chain of static provide calls. A dynamic
 * choice of deployment may bind compiled releases, never capture its closure. */
function entries(path: string, route: readonly string[]) {
    const project = new Project({
        useInMemoryFileSystem: true,
        compilerOptions: { noLib: true, noResolve: true },
    });
    const load = (file: string) =>
        project.getSourceFile(file) ?? project.createSourceFile(file, readFileSync(file, "utf8"));
    const main = (source: SourceFile) =>
        source
            .getExportAssignments()
            .find((item) => !item.isExportEquals())
            ?.getExpression();
    let source = load(path);
    let node: Node | undefined = main(source);
    let next = 0;
    const seen = new Set<Node>();
    while (node && !seen.has(node)) {
        seen.add(node);
        if (Node.isIdentifier(node)) {
            const name = node.getText();
            const block = node.getFirstAncestorByKind(SyntaxKind.Block);
            const local = block?.getVariableDeclaration(name) ?? source.getVariableDeclaration(name);
            if (local) {
                node = local.getInitializer();
                continue;
            }
            const imported = source
                .getImportDeclarations()
                .find(
                    (i) =>
                        i.getDefaultImport()?.getText() === name ||
                        i
                            .getNamedImports()
                            .some((n) => (n.getAliasNode() ?? n.getNameNode()).getText() === name)
                );
            if (!imported || !imported.getModuleSpecifierValue().startsWith(".")) break;
            const named = imported
                .getNamedImports()
                .find((n) => (n.getAliasNode() ?? n.getNameNode()).getText() === name);
            source = load(createJiti(source.getFilePath()).resolve(imported.getModuleSpecifierValue()));
            node = named ? source.getVariableDeclaration(named.getName())?.getInitializer() : main(source);
        } else if (Node.isCallExpression(node)) {
            const args = node.getArguments();
            const callee = node.getExpression().getText();
            if (callee === "provide" && next < route.length) {
                const bindings = bindingLiteral(source, args[1]);
                if (bindings.getProperties().some(Node.isSpreadAssignment))
                    throw new Error("Use static bindings when bundling inline functions.");
                const child = initializer(bindings.getProperty(route[next]!));
                if (child) {
                    node = child;
                    next++;
                    continue;
                }
            }
            if (["implementation", "owned", "provide"].includes(callee))
                node = args[callee === "implementation" ? 1 : 0];
            else break;
        } else if (
            Node.isParenthesizedExpression(node) ||
            Node.isSatisfiesExpression(node) ||
            Node.isAsExpression(node)
        ) {
            node = node.getExpression();
        } else break;
    }
    if (next !== route.length)
        throw new Error("Cannot statically resolve inline functions for " + route.join("."));
    // In adapter(contract, open), the factory takes the same path through
    // capture analysis and bundling as a named function on a module.
    const adapter =
        node && Node.isCallExpression(node) && node.getExpression().getText() === "adapter"
            ? node.getArguments()[1]
            : undefined;
    const module = adapter ? undefined : literal(source, node);
    path = source.getFilePath();
    const records = {
        functions: module?.getProperty("functions"),
        actionTypes: module?.getProperty("actionTypes"),
    };
    const handlers = (key: keyof typeof records) =>
        records[key] && literal(source, initializer(records[key]));
    const functions = handlers("functions"),
        actionTypes = handlers("actionTypes");
    const validateRecord = (record: NonNullable<typeof functions>) => {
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
    };
    for (const record of [module, functions, actionTypes]) if (record) validateRecord(record);
    const render = (
        name?: string,
        kind: "functions" | "actionTypes" = "functions",
        action?: InlineActionSource
    ) => {
        const property = (kind === "functions" ? functions : actionTypes)?.getProperties().find((p) => {
            if (!Node.isPropertyAssignment(p) && !Node.isShorthandPropertyAssignment(p)) return false;
            const key = p.getNameNode();
            return (Node.isStringLiteral(key) ? key.getLiteralText() : key.getText()) === name;
        });
        let root = name === undefined ? adapter : initializer(property);
        let cleanup: Node | undefined;
        if (action || (kind === "functions" && root && Node.isObjectLiteralExpression(root))) {
            const declaration = literal(source, root);
            validateRecord(declaration);
            root = initializer(declaration.getProperty("run"));
            if (action?.afterCommit) {
                cleanup = initializer(declaration.getProperty("afterCommit"));
                if (
                    !cleanup ||
                    !(
                        Node.isIdentifier(cleanup) ||
                        Node.isArrowFunction(cleanup) ||
                        Node.isFunctionExpression(cleanup)
                    )
                )
                    throw new Error("Use an inline arrow or a named handler for afterCommit.");
            }
        }
        if (
            !root ||
            !(Node.isIdentifier(root) || Node.isArrowFunction(root) || Node.isFunctionExpression(root))
        )
            throw new Error("Use an inline arrow or a named handler for " + (name ?? "adapter"));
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
                    // Destructured handler parameters and local variables travel
                    // with the handler, even when it lives inside a module constant.
                    if (node.getStart() <= declaration.getStart() && declaration.getEnd() <= node.getEnd())
                        continue;
                    const stmt =
                        declaration.getParent() === source
                            ? declaration
                            : declaration.getAncestors().find((a) => a.getParent() === source);
                    if (!stmt) continue;
                    if (declaration.getFirstAncestorByKind(SyntaxKind.Block))
                        throw new Error("A handler cannot capture assembly-local values. Use env instead.");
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
        let extra = "";
        if (cleanup) {
            inspect(cleanup);
            // Do not shadow any lexical import referenced by either handler.
            let alias = "__partyCleanup";
            while (source.getFullText().includes(alias)) alias += "_";
            extra =
                "const " + alias + "=(" + cleanup.getText() + "); export { " + alias + " as afterCommit };";
        }
        return [...captures]
            .sort(([a], [b]) => a - b)
            .map(([, code]) => code)
            .concat("export default (" + root.getText() + ");", extra)
            .join("\n");
    };
    return { path, render };
}

const buildError = (cause: unknown) =>
    cause instanceof Error ? cause : new Error("Module build failed", { cause });

/** Source is trusted local TypeScript. Only the selected functions and
 * serializable module data are allowed to enter a built release. */
const loadEntry = Effect.fnUntraced(function* (entry: string) {
    const path = resolve(entry);
    const input = yield* Effect.tryPromise({
        catch: buildError,
        try: async () => {
            const { default: mod } = await createJiti(import.meta.url, { moduleCache: false }).import<{
                default?: ModuleNode;
            }>(path);
            if (!mod) throw new Error("Expected a default export from " + path);
            return mod;
        },
    });
    return yield* packageNode(path, input, []);
});

// Treat standard Wasm named imports like ordinary ESM dependencies. The
// release contains bytes, not build-machine paths or live module instances.
// Libraries with imports require an explicit ABI and are deliberately excluded.
function wasmImports(libraries: Set<string>): Plugin {
    return {
        name: "ontology-wasm",
        setup(builder) {
            builder.onLoad({ filter: /\.wasm$/ }, ({ path }) => {
                const encoded = readFileSync(path).toString("base64");
                const { name, bytes } = wasmLibrary(encoded);
                const library = new WebAssembly.Module(bytes);
                if (WebAssembly.Module.imports(library).length)
                    throw new Error("Expected a WebAssembly library with no imports.");
                libraries.add(encoded);
                // Abstract over the platform's compiled-module loader.
                // esbuild resolves the named exports and handles collisions.
                const exports = WebAssembly.Module.exports(library).map(
                    ({ name }, index) =>
                        "const e" +
                        index +
                        "=instance.exports[" +
                        JSON.stringify(name) +
                        "];" +
                        "export {e" +
                        index +
                        " as " +
                        JSON.stringify(name) +
                        "};"
                );
                return {
                    contents: "const instance=new WebAssembly.Instance(" + name + ");" + exports.join("\n"),
                    loader: "js",
                };
            });
        },
    };
}

type Compiled = ModuleNode & {
    readonly actionTypes?: Readonly<Record<string, ActionSource>>;
    readonly functions?: Readonly<Record<string, FunctionSource>>;
};
const packageNode = Effect.fnUntraced(function* (
    entry: string,
    input: ModuleNode,
    route: readonly string[]
): Effect.fn.Return<Compiled, Error> {
    if (input.locals) {
        const locals: Record<string, NonNullable<ModuleNode["locals"]>[string]> = Object.create(null);
        for (const [slot, provider] of Object.entries(input.locals)) {
            locals[slot] =
                "manifest" in provider ? provider : yield* packageNode(entry, provider, [...route, slot]);
        }
        input = { ...input, locals };
    }
    if (input.bindings) {
        const bindings: Record<string, ModuleBinding> = Object.create(null);
        for (const [slot, provider] of Object.entries(input.bindings)) {
            if (
                "origin" in provider ||
                "lexical" in provider ||
                "manifest" in provider ||
                "signature" in provider
            ) {
                bindings[slot] = provider;
                continue;
            }
            bindings[slot] = yield* packageNode(entry, provider, [...route, slot]);
        }
        input = { ...input, bindings };
    }
    let select: ReturnType<typeof entries> | undefined;
    const bundle = (name?: string, kind?: "functions" | "actionTypes", action?: InlineActionSource) =>
        Effect.tryPromise({
            catch: buildError,
            try: async () => {
                select ??= entries(entry, route);
                const { path } = select;
                const libraries = new Set<string>();
                const result = await build({
                    plugins: [wasmImports(libraries)],
                    stdin: {
                        contents: select.render(name, kind, action),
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
                return libraries.size ? { source: output.text, wasm: [...libraries].sort() } : output.text;
            },
        });
    if ("adapter" in input && typeof input.adapter === "function")
        return { ...input, adapter: { javascript: yield* bundle(), export: "default" } };
    if (!("functions" in input || "actionTypes" in input)) return input as Compiled;
    const compiled: Record<string, Record<string, FunctionSource | ActionSource>> = Object.create(null);
    for (const kind of ["functions", "actionTypes"] as const) {
        const entries = input[kind];
        if (!entries) continue;
        const sources: Record<string, FunctionSource | ActionSource> = Object.create(null);
        for (const [name, value] of Object.entries(entries)) {
            if (typeof value === "function")
                sources[name] = { javascript: yield* bundle(name, kind), export: "default" };
            else if ("run" in value) {
                const { run: _, afterCommit, ...settings } = value;
                sources[name] = {
                    ...settings,
                    javascript: yield* bundle(name, kind, value),
                    export: "default",
                    ...(afterCommit && { afterCommit: "afterCommit" }),
                };
            } else sources[name] = value;
        }
        compiled[kind] = sources;
    }
    return { ...input, ...compiled } as Compiled;
});

/** Build a single distributable module with its dependency requirements. */
export const bundleModule = Effect.fn("Module.bundle")(function* (entry: string) {
    const input = yield* loadEntry(entry);
    if (input.router) return yield* Effect.fail(new Error("Use bundleDeployment to export a router."));
    if (
        !("ontology" in input) ||
        "adapter" in input ||
        "parameters" in input ||
        "upstream" in input ||
        "compose" in input
    )
        return yield* Effect.fail(new Error("Expected a source module."));
    return yield* Effect.try({ try: () => buildModule(input), catch: buildError });
});

/** An assembled application has concrete dependency choices. Its build result
 * includes every release, so deploy never needs a registry or a lockfile. */
export const bundleDeployment = Effect.fn("Module.package")(function* (
    entry: string,
    lock?: ModuleLock | "update"
) {
    const input = yield* loadEntry(entry);
    // A locked app remains a graph even after its last dependency is removed.
    // Otherwise a change to a standalone entry could skip lock verification.
    if (
        lock !== undefined ||
        input.bindings ||
        input.exports ||
        input.router ||
        "release" in input ||
        "compose" in input ||
        "adapter" in input ||
        "parameters" in input ||
        "upstream" in input ||
        "storage" in input
    )
        return yield* Effect.try({
            try: () => link(input, lock === undefined || lock === "update" ? undefined : { lock }),
            catch: buildError,
        });
    return yield* Effect.try({ try: () => buildModule(input), catch: buildError });
});
