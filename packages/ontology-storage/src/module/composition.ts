import { exportedOntology } from "@party-stack/ontology-spec";
import {
    aliasSurface,
    hasDynamicReferences,
    referenceTargets,
    type ContractAliases,
} from "@party-stack/ontology-spec/utils";
import { ontologyDefinitionContractSignature } from "../definition.js";
import type { OntologyIR } from "@party-stack/ontology-spec";

/** Each public member has one owner, which is an ordinary import slot. */
type Renames = Readonly<Record<string, string>>;
export interface CompositionPlan {
    /** Original names by public member. Sparse, with identity as the default. */
    readonly originals: { readonly objects: Renames; readonly actions: Renames; readonly functions: Renames };
    readonly aliases: Readonly<Record<string, ContractAliases>>;
    readonly objects: Readonly<Record<string, string>>;
    readonly actions: Readonly<Record<string, string>>;
    readonly functions: Readonly<Record<string, string>>;
}

export function planComposition(
    ir: OntologyIR,
    providers: readonly (readonly [string, OntologyIR])[],
    aliases: Readonly<Record<string, ContractAliases>> = {}
): CompositionPlan {
    const slots = new Map(providers);
    for (const slot of Object.keys(aliases))
        if (!slots.has(slot)) throw new TypeError("Unknown aliased import " + slot);
    const imports = providers.map(
        ([slot, source]) =>
            [slot, Object.hasOwn(aliases, slot) ? aliasSurface(source, aliases[slot]!) : source] as const
    );
    function reverse(owners: Map<string, string>, kind: keyof ContractAliases) {
        const result = new Map<string, string>();
        for (const [slot, slotAliases] of Object.entries(aliases))
            for (const [source, name] of Object.entries(slotAliases[kind] ?? {}))
                if (owners.get(name) === slot && name !== source) result.set(name, source);
        return Object.freeze(Object.fromEntries(result));
    }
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
    const objects = owners(expected.objectTypes, (ir) => ir.objectTypes);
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
        for (const [slot, source] of imports) {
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
        aliases,
        originals: Object.freeze({
            objects: reverse(objects.slots, "objectTypes"),
            actions: reverse(actions.slots, "actionTypes"),
            functions: reverse(functions.slots, "functions"),
        }),
        objects: Object.freeze(Object.fromEntries(objects.slots)),
        actions: Object.freeze(Object.fromEntries(actions.slots)),
        functions: Object.freeze(Object.fromEntries(functions.slots)),
    });
}

export interface ReferenceOrigin {
    readonly node: string;
    readonly ontology: OntologyIR;
    readonly target: string;
}

/** A provider of the referring object is valid only on a known reference path.
 * In particular a shared dependency cannot inherit a caller's private grant. */
export function verifyParentObject(ir: OntologyIR, origin?: ReferenceOrigin) {
    const object = ir.objectTypes[0];
    if (
        !origin ||
        !object ||
        ir.objectTypes.length !== 1 ||
        ir.policy ||
        ir.actionTypes.length ||
        ir.functions.length ||
        ir.linkTypes.length ||
        hasDynamicReferences(ir) ||
        referenceTargets(ir).size
    )
        throw new TypeError("A referring object requires a single read-only object on a reference path.");
    const parent = origin.ontology;
    const type = parent.objectTypes.find((t) => t.name === object.name);
    if (!type || !referenceTargets({ ...parent, objectTypes: [type] }).has(origin.target))
        throw new TypeError("The selected object must contain the opening reference.");
    const projected = exportedOntology(parent, {
        objectTypes: { [type.name]: object.properties.map((f) => f.name) },
    });
    planComposition(ir, [["source", projected]]);
}
