import type { Expression, FieldDef, MapExpression, OntologyIR, TypeDef } from "../ir/generated/types.js";

/** Static types of the lexical bindings in scope (MAP bindings), by name. */
export type LookupScope = ReadonlyMap<string, TypeDef>;

/** The declared type at an input/context/local-binding reference path, without unwrapping. */
function resolveReferencePath(
    ir: OntologyIR,
    expression: Expression,
    inputs: readonly FieldDef[],
    locals: LookupScope
): { type: TypeDef | undefined; optional: boolean } {
    let node = expression;
    let path: string[] = [];
    while (node.kind === "getAt") {
        path = [...node.value.path, ...path];
        node = node.value.source;
    }
    let optional = false;
    const resolve = (value: TypeDef | undefined, seen = new Set<string>()): TypeDef | undefined => {
        if (value?.kind === "optional") {
            optional = true;
            return resolve(value.value.type, seen);
        }
        if (value?.kind !== "reference") return value;
        if (seen.has(value.value.name)) return undefined;
        return resolve(
            ir.types.find((t) => t.name === value.value.name)?.type,
            new Set([...seen, value.value.name])
        );
    };
    let type =
        node.kind === "inputReference"
            ? inputs.find((field) => field.name === node.value.name)?.type
            : node.kind === "user"
              ? ir.user
              : node.kind === "contextReference"
                ? ir.context?.type
                : node.kind === "localReference"
                  ? locals.get(node.value.name)
                  : undefined;
    if (node.kind === "contextReference") path.unshift(node.value.name);
    for (const name of path) {
        const source = resolve(type);
        type =
            source?.kind === "struct"
                ? source.value.fields.find((field) => field.name === name)?.type
                : undefined;
    }
    return { type: resolve(type), optional };
}

/** LOOKUP accepts explicit input/context reference paths, and MAP bindings over a list of
 * object references drawn from one. Row relationships use related; a scalar foreign key is
 * not implicitly an object-reference property. */
export function resolveLookupReference(
    ir: OntologyIR,
    expression: Expression,
    inputs: readonly FieldDef[] = [],
    locals: LookupScope = new Map()
): { objectType: string; optional: boolean } | undefined {
    const { type, optional } = resolveReferencePath(ir, expression, inputs, locals);
    return type?.kind === "objectReference" ? { objectType: type.value.objectType, optional } : undefined;
}

/** The lookup scope inside a MAP body: its binding takes the element type of a source that is
 * an input/context/local reference path to a list, and otherwise shadows any outer binding. */
export function bindLookupScope(
    ir: OntologyIR,
    map: Pick<MapExpression, "binding" | "source">,
    inputs: readonly FieldDef[] = [],
    locals: LookupScope = new Map()
): LookupScope {
    const { type } = resolveReferencePath(ir, map.source, inputs, locals);
    const scope = new Map(locals);
    if (type?.kind === "list") scope.set(map.binding, type.value.elementType);
    else scope.delete(map.binding);
    return scope;
}
