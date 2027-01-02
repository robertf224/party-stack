import { handleTypes } from "./handleTypes.js";
import type { OntologyIR, TypeDef } from "../ir/generated/types.js";

/** Local symbol names in a composition. The original contract and release stay intact. */
export interface ContractAliases {
    readonly objectTypes?: Readonly<Record<string, string>>;
    readonly actionTypes?: Readonly<Record<string, string>>;
    readonly functions?: Readonly<Record<string, string>>;
}
export function localName(names: Readonly<Record<string, string>> | undefined, name: string) {
    return names && Object.hasOwn(names, name) ? names[name]! : name;
}

/** Rename declarations, link endpoints and references structurally. Never
 * search and replace arbitrary strings, literals, user data or handler code. */
export function aliasSurface(ir: OntologyIR, aliases: ContractAliases): OntologyIR {
    for (const kind of ["objectTypes", "functions", "actionTypes"] as const) {
        const names = aliases[kind];
        if (!names) continue;
        const actual = new Set(ir[kind].map((d) => d.name));
        for (const [from, to] of Object.entries(names))
            if (!actual.has(from) || !to.trim())
                throw new TypeError("Unknown or empty import alias for " + from);
        if (new Set([...actual].map((name) => localName(names, name))).size !== actual.size)
            throw new TypeError("Ambiguous aliases in " + kind);
    }
    // A source-bearing handle needs a reversible provenance mapping at
    // every open, including nested grants. Restrict this first projection
    // to values whose serialized representation is invariant under rename.
    const named = new Map(ir.types.map((t) => [t.name, t.type]));
    for (const obj of ir.objectTypes)
        if (
            localName(aliases.objectTypes, obj.name) !== obj.name &&
            obj.properties.some((p) => !handleTypes(p.type, named).next().done)
        )
            throw new TypeError("Cannot rename a source of private handles: " + obj.name);
    const object = (name: string) => localName(aliases.objectTypes, name);
    const type = (t: TypeDef): TypeDef => {
        switch (t.kind) {
            case "objectReference":
                return { ...t, value: { ...t.value, objectType: object(t.value.objectType) } };
            case "optional":
                return { ...t, value: { ...t.value, type: type(t.value.type) } };
            case "encrypted":
                return { ...t, value: { ...t.value, type: type(t.value.type) } };
            case "map":
                return {
                    ...t,
                    value: { ...t.value, keyType: type(t.value.keyType), valueType: type(t.value.valueType) },
                };
            case "stream":
            case "list":
                return { ...t, value: { ...t.value, elementType: type(t.value.elementType) } };
            case "struct":
                return { ...t, value: { ...t.value, fields: t.value.fields.map(field) } };
            case "union":
                return { ...t, value: { ...t.value, variants: t.value.variants.map(field) } };
            case "result":
                return {
                    ...t,
                    value: { ...t.value, okType: type(t.value.okType), errType: type(t.value.errType) },
                };
            default:
                return t;
        }
    };
    const field = <T extends { type: TypeDef }>(p: T) => ({ ...p, type: type(p.type) });
    const rename = <T extends { name: string; id?: string }>(
        def: T,
        names: Readonly<Record<string, string>> | undefined
    ) => {
        const name = localName(names, def.name);
        return name === def.name ? def : { ...def, name, id: name };
    };
    return {
        ...ir,
        ...(ir.user && { user: type(ir.user) }),
        types: ir.types.map(field),
        objectTypes: ir.objectTypes.map((t) => ({
            ...rename(t, aliases.objectTypes),
            ...(t.lifecycle && {
                lifecycle: Object.fromEntries(
                    Object.entries(t.lifecycle).map(([op, name]) => [
                        op,
                        localName(aliases.actionTypes, name),
                    ])
                ),
            }),
            properties: t.properties.map(field),
        })),
        actionTypes: ir.actionTypes.map((a) => ({
            ...rename(a, aliases.actionTypes),
            parameters: a.parameters.map(field),
            ...(a.returnType && { returnType: type(a.returnType) }),
        })),
        functions: ir.functions.map((f) => ({
            ...rename(f, aliases.functions),
            parameters: f.parameters.map(field),
            returnType: type(f.returnType),
        })),
        linkTypes: ir.linkTypes.map((l) => {
            const source = { ...l.source, objectType: object(l.source.objectType) };
            const target = { ...l.target, objectType: object(l.target.objectType) };
            return {
                ...l,
                source,
                target,
                ...(source.objectType !== l.source.objectType && {
                    id: source.objectType + "." + target.name,
                }),
            };
        }),
    };
}
