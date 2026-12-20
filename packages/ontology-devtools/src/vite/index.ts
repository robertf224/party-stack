import { transformAsync, types as t, type NodePath, type PluginObj } from "@babel/core";
import type { Plugin } from "vite-plus";

const hooks = "@party-stack/ontology-react";
const builders = new Set(["@party-stack/ontology/query", "@party-stack/ontology-spec/query"]);
const marker = "party-stack-demand-attribution";
type ComponentPath = NodePath<t.FunctionDeclaration | t.FunctionExpression | t.ArrowFunctionExpression>;

function componentName(path: ComponentPath): string | undefined {
    if ((path.isFunctionDeclaration() || path.isFunctionExpression()) && path.node.id)
        return path.node.id.name;
    const parent = path.parentPath;
    return parent.isVariableDeclarator() && t.isIdentifier(parent.node.id) ? parent.node.id.name : undefined;
}

/** Use explicit annotations for inline data and subscribed references.
 * Instrumentation never reads a reference or subscribes to it.
 * Destructuring may rename a property or supply a default. Always use the
 * resulting binding, never re-evaluate the original expression. */
function fragmentProps(program: t.Program) {
    const names = new Set<string>();
    const aliases = new Map<string, t.TSType>();
    for (const item of program.body) {
        if (t.isImportDeclaration(item)) {
            const source = item.source.value;
            for (const spec of item.specifiers) {
                if (!t.isImportSpecifier(spec) || !t.isIdentifier(spec.imported)) continue;
                const name = spec.imported.name;
                if (
                    (name === "FragmentData" && (builders.has(source) || source === hooks)) ||
                    ((name === "FragmentRef" || name === "ListFragmentRef") &&
                        (source === hooks || source === "@party-stack/ontology"))
                )
                    names.add(spec.local.name);
            }
        }
        const node = t.isExportNamedDeclaration(item) ? item.declaration : item;
        if (t.isTSTypeAliasDeclaration(node)) aliases.set(node.id.name, node.typeAnnotation);
        if (t.isTSInterfaceDeclaration(node)) aliases.set(node.id.name, t.tsTypeLiteral(node.body.body));
    }
    const resolve = (type?: t.TSType) => {
        const seen = new Set<string>();
        while (t.isTSTypeReference(type) && t.isIdentifier(type.typeName)) {
            const name = type.typeName.name;
            if (!aliases.has(name) || seen.has(name)) break;
            seen.add(name);
            type = aliases.get(name);
        }
        return type;
    };
    return (component: ComponentPath) => {
        const refs: t.Expression[][] = [];
        if (!names.size) return refs;
        const props = component.node.params[0];
        if (
            !(t.isObjectPattern(props) || t.isIdentifier(props)) ||
            !t.isTSTypeAnnotation(props.typeAnnotation)
        )
            return refs;
        const type = resolve(props.typeAnnotation.typeAnnotation);
        if (!t.isTSTypeLiteral(type)) return refs;
        for (const member of type.members) {
            if (!t.isTSPropertySignature(member) || member.computed || !t.isIdentifier(member.key)) continue;
            const ref = resolve(member.typeAnnotation?.typeAnnotation);
            if (!t.isTSTypeReference(ref) || !t.isIdentifier(ref.typeName) || !names.has(ref.typeName.name))
                continue;
            const name = member.key.name;
            if (t.isIdentifier(props)) {
                refs.push([t.identifier(props.name), t.stringLiteral(name)]);
                continue;
            }
            const pair = props.properties.find(
                (prop) => t.isObjectProperty(prop) && !prop.computed && t.isIdentifier(prop.key, { name })
            );
            if (!t.isObjectProperty(pair)) continue;
            const value = t.isAssignmentPattern(pair.value) ? pair.value.left : pair.value;
            if (t.isIdentifier(value)) refs.push([t.identifier(value.name)]);
        }
        return refs;
    };
}

export async function transformDemandAttribution(code: string, filename: string) {
    if (
        code.includes(marker) ||
        !(code.includes(hooks) || code.includes("FragmentData") || code.includes("FragmentRef"))
    )
        return null;
    let modified = false;
    const instrumentation = (): PluginObj => {
        const owners = new Map<
            t.Node,
            { path: ComponentPath; name: string; owner: t.Identifier; fragments: t.Expression[][] }
        >();
        function ownerFor(path: ComponentPath) {
            const name = componentName(path);
            if (!name || !/^[A-Z]/u.test(name)) return;
            let owner = owners.get(path.node);
            if (!owner) {
                owner = { path, name, owner: path.scope.generateUidIdentifier("demandOwner"), fragments: [] };
                owners.set(path.node, owner);
            }
            return owner;
        }
        let propsFor: ReturnType<typeof fragmentProps>;
        let ownerHook: t.Identifier;
        let queryHook: t.Identifier;
        let fragmentHook: t.Identifier;
        let hasQueries = false;
        let hasFragments = false;
        return {
            visitor: {
                Program: {
                    enter(path) {
                        propsFor = fragmentProps(path.node);
                        const fresh = (base: string) => {
                            let name = base,
                                suffix = 0;
                            while (path.scope.hasBinding(name)) name = `${base}${++suffix}`;
                            return t.identifier(name);
                        };
                        ownerHook = fresh("usePartyStackDemandOwner");
                        queryHook = fresh("usePartyStackDemandQuery");
                        fragmentHook = fresh("usePartyStackDemandFragment");
                    },
                    exit(path) {
                        if (!owners.size) return;
                        for (const entry of owners.values()) {
                            if (!t.isBlockStatement(entry.path.node.body))
                                entry.path.node.body = t.blockStatement([
                                    t.returnStatement(entry.path.node.body),
                                ]);
                            entry.path.node.body.body.unshift(
                                t.variableDeclaration("const", [
                                    t.variableDeclarator(
                                        entry.owner,
                                        t.callExpression(ownerHook, [
                                            t.stringLiteral(entry.name),
                                            t.stringLiteral(
                                                `${filename}:${entry.path.node.loc?.start.line ?? 1}`
                                            ),
                                        ])
                                    ),
                                ])
                            );
                            entry.path.node.body.body.splice(
                                1,
                                0,
                                ...entry.fragments.map((args) =>
                                    t.expressionStatement(
                                        t.callExpression(fragmentHook, [t.cloneNode(entry.owner), ...args])
                                    )
                                )
                            );
                            entry.path.traverse({
                                JSXOpeningElement(element) {
                                    if (
                                        !t.isJSXIdentifier(element.node.name) ||
                                        !/^[a-z]/u.test(element.node.name.name)
                                    )
                                        return;
                                    let ancestor = element.getFunctionParent();
                                    while (ancestor && !owners.has(ancestor.node))
                                        ancestor = ancestor.getFunctionParent();
                                    if (ancestor?.node !== entry.path.node) return;
                                    if (
                                        element.node.attributes.some(
                                            (attr) =>
                                                t.isJSXAttribute(attr) &&
                                                t.isJSXIdentifier(attr.name, { name: "data-ps-demand-owner" })
                                        )
                                    )
                                        return;
                                    element.node.attributes.push(
                                        t.jsxAttribute(
                                            t.jsxIdentifier("data-ps-demand-owner"),
                                            t.jsxExpressionContainer(
                                                t.memberExpression(
                                                    t.cloneNode(entry.owner),
                                                    t.identifier("id")
                                                )
                                            )
                                        )
                                    );
                                },
                            });
                        }
                        path.unshiftContainer(
                            "body",
                            t.importDeclaration(
                                [
                                    t.importSpecifier(ownerHook, t.identifier("useDemandOwner")),
                                    ...(hasQueries
                                        ? [t.importSpecifier(queryHook, t.identifier("useDemandQuery"))]
                                        : []),
                                    ...(hasFragments
                                        ? [t.importSpecifier(fragmentHook, t.identifier("useDemandFragment"))]
                                        : []),
                                ],
                                t.stringLiteral("@party-stack/ontology-devtools/attribution")
                            )
                        );
                        path.addComment("leading", marker);
                        modified = true;
                    },
                },
                "FunctionDeclaration|FunctionExpression|ArrowFunctionExpression"(path) {
                    const component = path as ComponentPath;
                    const refs = propsFor(component);
                    if (!refs.length) return;
                    const owner = ownerFor(component);
                    if (!owner) return;
                    owner.fragments.push(...refs);
                    hasFragments = true;
                },
                CallExpression(path) {
                    const callee = path.get("callee");
                    if (!callee.isIdentifier()) return;
                    const binding = callee.scope.getBinding(callee.node.name);
                    if (!binding?.path.isImportSpecifier()) return;
                    const imported = binding.path.node.imported;
                    const name = t.isIdentifier(imported) ? imported.name : imported.value;
                    if (
                        !binding.path.parentPath.isImportDeclaration() ||
                        binding.path.parentPath.node.source.value !== hooks ||
                        (name !== "useLiveQuery" && name !== "useLiveSuspenseQuery")
                    )
                        return;
                    const parent = path.getFunctionParent();
                    if (
                        !parent ||
                        !(
                            parent.isFunctionDeclaration() ||
                            parent.isFunctionExpression() ||
                            parent.isArrowFunctionExpression()
                        )
                    )
                        return;
                    const entry = ownerFor(parent);
                    if (!entry) return;
                    hasQueries = true;
                    path.replaceWith(t.callExpression(queryHook, [t.cloneNode(entry.owner), path.node]));
                    path.skip();
                },
            },
        };
    };
    const result = await transformAsync(code, {
        filename,
        configFile: false,
        babelrc: false,
        parserOpts: { plugins: ["typescript", "jsx"] },
        plugins: [instrumentation],
        sourceMaps: true,
        sourceFileName: filename,
    });
    return modified && result?.code ? { code: result.code, map: result.map } : null;
}

/** Opt-in, development-only instrumentation; production source is left untouched. */
export function demandAttribution(): Plugin {
    let root = "";
    return {
        name: "party-stack:demand-attribution",
        apply: "serve",
        enforce: "pre",
        configResolved(config) {
            root = `${config.root}/`;
        },
        async transform(code, id) {
            const file = id.split("?")[0]!;
            if (
                !/\.[jt]sx$/u.test(file) ||
                file.includes("/node_modules/") ||
                file.includes("/ontology-devtools/") ||
                /\.(test|spec)\./u.test(file)
            )
                return;
            return transformDemandAttribution(code, file.startsWith(root) ? file.slice(root.length) : file);
        },
    };
}
