import type { OntologyIR, TypeDef } from "../ir/generated/types.js";

/** Handle types reachable through declared value containers. Encrypted values are opaque. */
export function* handleTypes(
    type: TypeDef,
    types: ReadonlyMap<string, TypeDef>,
    seen = new Set<string>()
): Generator<Extract<TypeDef, { kind: "attachment" | "ontologyReference" | "egressReference" }>> {
    switch (type.kind) {
        case "egressReference":
        case "ontologyReference":
        case "attachment":
            yield type;
            return;
        case "reference": {
            const { name } = type.value;
            if (seen.has(name)) return;
            seen.add(name);
            const next = types.get(name);
            if (next) yield* handleTypes(next, types, seen);
            return;
        }
        case "optional":
            return yield* handleTypes(type.value.type, types, seen);
        case "list":
            return yield* handleTypes(type.value.elementType, types, seen);
        case "map":
            return yield* handleTypes(type.value.valueType, types, seen);
        case "struct":
            for (const field of type.value.fields) yield* handleTypes(field.type, types, seen);
            return;
        case "union":
            for (const variant of type.value.variants) yield* handleTypes(variant.type, types, seen);
            return;
        case "result":
            yield* handleTypes(type.value.okType, types, seen);
            yield* handleTypes(type.value.errType, types, seen);
    }
}

/** The public schema itself declares which kinds of instance can be opened. */
export function referenceTargets(ir: OntologyIR): Set<string> {
    const types = new Map(ir.types.map((t) => [t.name, t.type]));
    const targets = new Set<string>();
    for (const object of ir.objectTypes)
        for (const property of object.properties)
            for (const handle of handleTypes(property.type, types))
                if (handle.kind === "ontologyReference") targets.add(handle.value.ontology);
    return targets;
}

/** Egress references, like ontology references, infer their binding from
 * reachable properties. A parameter alone never grants access. */
export function egressTargets(
    ir: OntologyIR,
    source?: { readonly objectType: string; readonly property: string }
): Set<string> {
    const types = new Map(ir.types.map((t) => [t.name, t.type]));
    const targets = new Set<string>();
    for (const object of ir.objectTypes) {
        if (source && object.name !== source.objectType) continue;
        for (const property of object.properties) {
            if (source && property.name !== source.property) continue;
            for (const handle of handleTypes(property.type, types))
                if (handle.kind === "egressReference") targets.add(handle.value.egress);
        }
    }
    return targets;
}
