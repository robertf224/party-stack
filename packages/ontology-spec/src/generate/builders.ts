import { Project, VariableDeclarationKind } from "ts-morph";
import { buildJsDocs } from "./utils/buildJsDocs.js";
import { checkBinding, modelNames, renderPropertyName } from "./utils/modelNames.js";
import type { NamedTypeDef, OntologyIR, TypeDef, UnionTypeDef } from "../ir/index.js";

export interface GenerateBuildersOpts {
    /** The name of the main export (e.g., "o" for `o.string()`). */
    exportName: string;
    /** If set, promotes this union type's variants to the top level of the export. */
    promoted?: string;
}

// A shorthand must be distinguishable from the record form at runtime.
// Unknown, maps, and nested structs can themselves look like a field bag.
function builderFor(types: Map<string, TypeDef>, name: string, variant: UnionTypeDef["variants"][number]) {
    const resolve = (type: TypeDef): TypeDef | undefined => {
        const seen = new Set<string>();
        while (type.kind === "ref") {
            const { name } = type.value;
            const next = types.get(name);
            if (!next || seen.has(name)) return;
            seen.add(name);
            type = next;
        }
        return type;
    };
    const kind = JSON.stringify(variant.name);
    const shape = `Extract<t.${name}, { kind: ${kind} }>["value"]`;
    const payload = resolve(variant.type);
    if (payload?.kind === "struct") {
        const fields = payload.value.fields;
        if (fields.every((field) => field.type.kind === "optional")) {
            return `emptyVariant<${kind}, ${shape}>(${kind})`;
        }
        if (fields.length === 1) {
            const field = fields[0]!;
            const inner = resolve(field.type)?.kind;
            const key = JSON.stringify(field.name);
            if (
                inner &&
                (["list", "boolean", "string", "integer", "float", "double"].includes(inner) ||
                    (inner === "union" && !["kind", "value"].includes(field.name)))
            )
                return `singleVariant<${kind}, ${key}, ${shape}>(${kind}, ${key})`;
        }
    }
    return `<const Value extends ${shape}>(value: Value) => ({ kind: ${kind} as const, value })`;
}

export function generateBuilders(schema: Pick<OntologyIR, "types">, opts: GenerateBuildersOpts): string {
    const project = new Project({ useInMemoryFileSystem: true });
    const sourceFile = project.createSourceFile("builders.ts", "");

    const unionTypes = schema.types.filter((type) => type.type.kind === "union") as Array<
        NamedTypeDef & {
            type: { kind: "union"; value: UnionTypeDef };
        }
    >;

    if (unionTypes.length === 0) {
        return "";
    }

    sourceFile.addImportDeclaration({
        moduleSpecifier: "./types.js",
        namespaceImport: "t",
    });

    const aliases = modelNames({ types: schema.types });
    const types = new Map(schema.types.map(({ name, type }) => [name, type]));
    const unionTypeToBuilders = (name: string, union: UnionTypeDef) =>
        union.variants.map((variant) => ({
            name: variant.name,
            builder: builderFor(types, aliases.types.get(name)!, variant),
        }));
    const promotedType = unionTypes.find((type) => type.name === opts.promoted);
    const promotedBuilders = promotedType ? unionTypeToBuilders(opts.promoted!, promotedType.type.value) : [];

    const nestedTypes = unionTypes
        .filter((type) => type.name !== opts.promoted)
        .map((type) => ({
            ...type,
            builders: unionTypeToBuilders(type.name, type.type.value),
        }));
    const all = [...promotedBuilders, ...nestedTypes.flatMap((type) => type.builders)];
    if (all.some(({ builder }) => builder.startsWith("emptyVariant<")))
        sourceFile.addStatements(`function emptyVariant<K extends string, V>(kind: K) {
            function make(): {kind: K; value: Record<never, never>};
            function make<const A extends V>(value: A): {kind: K; value: A};
            function make(value?: V) { return {kind, value: value ?? {}} }
            return make;
        }`);
    if (all.some(({ builder }) => builder.startsWith("singleVariant<")))
        sourceFile.addStatements(`function singleVariant<K extends string, F extends string, V extends Record<F,unknown>>(kind: K, field: F) {
            function make<const A extends V[F]>(value: A): {kind: K; value: Record<F,A>};
            function make<const A extends V>(value: A): {kind: K; value: A};
            function make(value: V | V[F]): {kind: K; value: unknown} {
                return {kind, value: value != null && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value,field) ? value : { [field]:value }};
            }
            return make;
        }`);

    const names = new Set(["t", "emptyVariant", "singleVariant"]);
    const binding = (name: string) => {
        if (names.has(name)) throw new TypeError("Duplicate builder export " + name);
        names.add(name);
        return checkBinding(name);
    };

    for (const builder of promotedBuilders) {
        sourceFile.addVariableStatement({
            isExported: true,
            declarationKind: VariableDeclarationKind.Const,
            declarations: [{ name: binding(builder.name), initializer: builder.builder }],
            docs: buildJsDocs({ deprecated: promotedType?.deprecated }),
        });
    }

    for (const nestedType of nestedTypes) {
        const builders = nestedType.builders;
        sourceFile.addVariableStatement({
            isExported: true,
            declarationKind: VariableDeclarationKind.Const,
            declarations: [
                {
                    name: binding(nestedType.name),
                    initializer: `{ ${builders.map((builder) => `${builder.name === "__proto__" ? '["__proto__"]' : renderPropertyName(builder.name)}: ${builder.builder}`).join(", ")} }`,
                },
            ],
            docs: buildJsDocs({ deprecated: nestedType.deprecated }),
        });
    }

    const exportNames = [
        ...promotedBuilders.map((builder) => builder.name),
        ...nestedTypes.map((type) => type.name),
    ];
    sourceFile.addVariableStatement({
        isExported: true,
        declarationKind: VariableDeclarationKind.Const,
        declarations: [{ name: binding(opts.exportName), initializer: `{ ${exportNames.join(", ")} }` }],
    });

    const statements = sourceFile.getVariableStatements();
    for (const statement of statements.slice(0, -1)) {
        statement.appendWhitespace("\n");
    }

    return sourceFile.getFullText().trim();
}
