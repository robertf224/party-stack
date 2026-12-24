import { exportedOntology } from "@party-stack/ontology-spec";
import { referenceTargets } from "@party-stack/ontology-spec/utils";
import { ontologyDefinitionContractSignature } from "../definition.js";
import type { OntologyIR } from "@party-stack/ontology-spec";

/** Each public member has one owner. A null owner is the readable object
 * containing this reference, projected to the declared columns. */
export interface CompositionPlan {
    readonly objects: Readonly<Record<string, string | null>>;
    readonly actions: Readonly<Record<string, string>>;
    readonly functions: Readonly<Record<string, string>>;
}

export function planComposition(
    ir: OntologyIR,
    imports: readonly (readonly [string, OntologyIR])[],
    fromParent?: string,
    parent?: OntologyIR
): CompositionPlan {
    // Match the calls made by the composition. Its own policy can bind
    // additional arguments before forwarding the call to a source.
    const expected = exportedOntology({ ...ir, policy: undefined });
    const owners = <T extends { name: string }>(
        requested: readonly T[],
        members: (source: OntologyIR) => readonly T[]
    ) => {
        const selected = new Set(requested.map((item) => item.name));
        const known = new Map<string, [string, T]>();
        for (const [slot, source] of imports)
            for (const item of members(source)) {
                if (!selected.has(item.name)) continue;
                if (known.has(item.name)) throw new TypeError("Ambiguous composed member " + item.name);
                known.set(item.name, [slot, item]);
            }
        const slots = new Map<string, string>();
        const actual = requested.map((item) => {
            const owner = known.get(item.name);
            if (!owner) throw new TypeError("Missing composed member " + item.name);
            slots.set(item.name, owner[0]);
            return owner[1];
        });
        return { slots, actual };
    };
    const local = expected.objectTypes.filter((t) => t.name !== fromParent);
    const objects = owners(local, (ir) => ir.objectTypes);
    const objectOwners = new Map<string, string | null>(objects.slots);
    if (fromParent !== undefined) {
        const projection = expected.objectTypes.find((o) => o.name === fromParent);
        if (
            !parent ||
            !projection ||
            imports.some(([, source]) => source.objectTypes.some((o) => o.name === fromParent))
        )
            throw new TypeError("A parent projection requires an unambiguous reference source.");
        const original = parent.objectTypes.find((t) => t.name === fromParent);
        if (!original || !ir.id || !referenceTargets({ ...parent, objectTypes: [original] }).has(ir.id))
            throw new TypeError("The parent object does not reference this ontology.");
        const projected = exportedOntology(parent, {
            objectTypes: { [fromParent]: projection.properties.map((f) => f.name) },
        });
        if (referenceTargets(projected).size)
            throw new TypeError("A parent projection cannot re-export an ontology reference.");
        objects.actual.push(projected.objectTypes[0]!);
        objectOwners.set(fromParent, null);
    }
    const actions = owners(expected.actionTypes, (ir) => ir.actionTypes);
    const functions = owners(expected.functions, (ir) => ir.functions);
    // Compare the same public signatures used for ordinary module imports.
    // Imported types can have different presentation metadata and provider IDs.
    const candidate: OntologyIR = {
        ...expected,
        objectTypes: objects.actual,
        actionTypes: actions.actual,
        functions: functions.actual,
    };
    const signature = ontologyDefinitionContractSignature(expected);
    if (ontologyDefinitionContractSignature(candidate) !== signature)
        throw new TypeError("The composed contract does not match its sources.");
    // Compare a source's named types together, without walking the whole
    // definition once per referenced type.
    if (expected.types.length)
        for (const [slot, source] of [
            ...imports,
            ...(parent && fromParent ? [["parent", parent] as const] : []),
        ]) {
            const types = new Map(source.types.map((type) => [type.name, type]));
            if (!expected.types.some((t) => types.has(t.name))) continue;
            if (
                ontologyDefinitionContractSignature({
                    ...expected,
                    types: expected.types.map((type) => types.get(type.name) ?? type),
                }) !== signature
            )
                throw new TypeError("Incompatible named types in " + slot);
        }
    return Object.freeze({
        objects: Object.freeze(Object.fromEntries(objectOwners)),
        actions: Object.freeze(Object.fromEntries(actions.slots)),
        functions: Object.freeze(Object.fromEntries(functions.slots)),
    });
}
