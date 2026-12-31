import type { OntologyIR, TypeDef } from "../ir/generated/types.js";

/** Slot names are static identifiers in the deployment's bindings. */
export function validEgressSlot(slot: string): boolean {
    return typeof slot === "string" && slot.length > 0 && slot.trim() === slot;
}

/** Handle types reachable through declared value containers. Encrypted values are opaque. */
export function* handleTypes(
    type: TypeDef,
    types: ReadonlyMap<string, TypeDef>,
    seen = new Set<string>()
): Generator<
    Extract<
        TypeDef,
        { kind: "subscription" | "attachment" | "ontologyReference" | "egressReference" | "encrypted" }
    >
> {
    switch (type.kind) {
        case "subscription":
        case "egressReference":
        case "ontologyReference":
        case "encrypted":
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
        case "stream":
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

function* propertyHandles(ir: OntologyIR) {
    const types = new Map(ir.types.map((t) => [t.name, t.type]));
    for (const object of ir.objectTypes)
        for (const property of object.properties) yield* handleTypes(property.type, types);
}

/** A dynamic parameter alone never grants access to instances. */
export function hasDynamicReferences(ir: OntologyIR): boolean {
    for (const handle of propertyHandles(ir))
        if (handle.kind === "ontologyReference" && handle.value.ontology === undefined) return true;
    return false;
}

/** Only instructions can allocate a handle. Literals are opaque user data. */
function allocationTargets(node: unknown, kind: "createOntology" | "deriveEgress", targets: Set<string>) {
    if (!node || typeof node !== "object") return;
    if ("kind" in node) {
        if (node.kind === "literal") return;
        if (node.kind === kind && "value" in node) {
            const value = node.value;
            if (value && typeof value === "object") {
                const slot =
                    kind === "deriveEgress"
                        ? "egress" in value && value.egress
                        : "ontology" in value && value.ontology;
                if (typeof slot === "string") targets.add(slot);
            }
        }
    }
    for (const child of Object.values(node)) allocationTargets(child, kind, targets);
}

/** Report possible approvals even in conditional edits. This is for review,
 * never a substitute for validating the grant at execution. */
export function derivedEgress(program: OntologyIR["actionTypes"][number]["program"]): Set<string> {
    const targets = new Set<string>();
    allocationTargets(program, "deriveEgress", targets);
    return targets;
}

/** Typed properties declare their provider directly. Dynamic properties
 * require only providers selected by the ontology's action programs. */
export function referenceTargets(ir: OntologyIR): Set<string> {
    const targets = new Set<string>();
    let dynamic = false;
    for (const handle of propertyHandles(ir)) {
        if (handle.kind !== "ontologyReference") continue;
        if (handle.value.ontology === undefined) dynamic = true;
        else targets.add(handle.value.ontology);
    }
    if (dynamic)
        for (const action of ir.actionTypes) allocationTargets(action.program, "createOntology", targets);
    return targets;
}

/** Egress references, like ontology references, infer their binding from
 * reachable properties. A parameter alone never grants access. */
export function egressTargets(ir: OntologyIR): Set<string> {
    const targets = new Set<string>();
    for (const handle of propertyHandles(ir))
        if (handle.kind === "egressReference") targets.add(handle.value.egress);
    return targets;
}
