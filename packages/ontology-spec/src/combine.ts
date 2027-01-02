import { exportedOntology, moduleSlots, type ComposedModule, type ModuleNode } from "./composition.js";
import { validate, type OntologyIR, type PolicyDef, type QuerySelection } from "./ir/index.js";
import { grants } from "./query/ir.js";
import { validatePolicy } from "./query/policy.js";
import { publicUserType } from "./utils/context.js";
import type { ObjectGroup } from "./subscriptions.js";

type Source = Extract<ModuleNode, { readonly ontology: OntologyIR }> & {
    readonly compose?: never;
    readonly upstream?: never;
    readonly adapter?: never;
    readonly signature?: never;
};

function localParts(composition: ModuleNode & ComposedModule) {
    if (composition.aliases || composition.exports || composition.locals)
        throw new TypeError("Compose unprojected local implementations before selecting a public view.");
    const slots = Object.keys(composition.imports ?? {}).sort();
    if (!slots.length) throw new TypeError("Expected local implementations.");
    const destinations = new Set<string>();
    return slots.map((slot): Source => {
        const input = composition.bindings?.[slot];
        if (
            !input ||
            !("ontology" in input) ||
            "lexical" in input ||
            "compose" in input ||
            "adapter" in input ||
            "signature" in input ||
            "upstream" in input ||
            "storage" in input ||
            "history" in input
        )
            throw new TypeError("Expected an unplaced local implementation at " + slot + ".");
        // A direct grant or a selected property can move with its consumer. Ontology dependencies
        // have their own instance identity and must be resolved on the parent.
        const { egress, values } = moduleSlots(input);
        if (
            input.parameters ||
            input.exports ||
            input.imports ||
            input.locals ||
            input.scopes ||
            Object.entries(input.bindings ?? {}).some(([key, binding]) =>
                values.has(key)
                    ? !("constant" in binding || "provider" in binding)
                    : !egress.has(key) || !("origin" in binding || "provider" in binding)
            )
        )
            throw new TypeError(
                "Resolve ontology imports and project exports on the combined implementation at " + slot + "."
            );
        for (const key of [...egress, ...values.keys()]) {
            // Even an unfilled dependency could accidentally inherit another
            // component's credential when the two slot maps are merged.
            if (destinations.has(key))
                throw new TypeError(
                    "Ambiguous component " + (egress.has(key) ? "egress " : "value ") + key + "."
                );
            destinations.add(key);
        }
        if (input.components)
            throw new TypeError("Combine local components in one assembly, including " + slot + ".");
        if (
            input.ontology.context ||
            validate(input.ontology).kind === "err" ||
            validatePolicy(input.ontology).length
        )
            throw new TypeError(
                "Expected a valid independent schema without session inputs at " + slot + "."
            );
        return input;
    });
}

/** Root projection labels are local to the policy author. Conditions and
 * bindings deliberately remain intact, including empty conditional arms. */
function combinePolicies(
    parts: readonly Pick<Source, "ontology">[],
    domain?: PolicyDef
): PolicyDef | undefined {
    if (!parts.some((p) => p.ontology.policy)) return domain;
    if (domain) throw new TypeError("A combined policy cannot replace component policies.");
    const policies = parts.map(({ ontology }) => ontology.policy ?? grants(ontology));
    const select: QuerySelection[] = [];
    for (const policy of policies) {
        for (const item of policy.objects.select) {
            select.push(
                item.kind === "sub"
                    ? { ...item, value: { ...item.value, name: "grant" + select.length } }
                    : item
            );
        }
    }
    return {
        objects: { select },
        actions: policies.flatMap((p) => p.actions ?? []),
        functions: policies.flatMap((p) => p.functions ?? []),
    };
}

/** Compile to an ordinary local implementation before packaging. There is one
 * writer, receipt table, journal, policy, migration history and alarm. */
export function combineImplementations(composition: ModuleNode & ComposedModule): ModuleNode {
    const parts = localParts(composition);
    const { ontology: api } = composition;
    const ontology = componentSchema(api, parts);
    if (JSON.stringify(exportedOntology(ontology)) !== JSON.stringify(exportedOntology(api)))
        throw new TypeError("Combining implementations requires their complete disjoint surface.");
    const components = Object.fromEntries(
        Object.keys(composition.imports!)
            .sort()
            .map((slot, i) => {
                const { ontology, revision, migrations } = parts[i]!;
                return [
                    slot,
                    {
                        ontology,
                        ...(revision !== undefined && { revision }),
                        ...(migrations?.length && { migrations }),
                    },
                ];
            })
    );
    const map = <T>(get: (p: Source) => Readonly<Record<string, T>> | undefined) => {
        const entries = parts.flatMap((p) => Object.entries(get(p) ?? {}));
        if (new Set(entries.map(([k]) => k)).size !== entries.length)
            throw new TypeError("Ambiguous implementation binding.");
        return entries.length ? Object.fromEntries(entries) : undefined;
    };
    const actionTypes = map((p) => p.actionTypes);
    const functions = map((p) => p.functions);
    const bindings = map((p) => p.bindings);
    // Keep whole groups until the packager checks keys across every contributor.
    const objects: ObjectGroup[] = [];
    for (const { objects: declarations } of parts) {
        if (!declarations) continue;
        const groups: readonly ObjectGroup[] = Array.isArray(declarations)
            ? declarations
            : [{ values: declarations }];
        for (const group of groups) objects.push(group);
    }
    const indexes = parts.flatMap((p) => p.indexes ?? []);
    return {
        ontology,
        components,
        ...(actionTypes && { actionTypes }),
        ...(functions && { functions }),
        ...(bindings && { bindings }),
        ...(indexes.length && { indexes }),
        ...(objects.length && { objects }),
    };
}

/** Rebuild one schema from the exact component versions in a revision.
 * Preserve the root's explicit policy when the components are policy-free. */
export function componentSchema(api: OntologyIR, parts: readonly { readonly ontology: OntologyIR }[]) {
    const identity = JSON.stringify(api.user);
    const key = JSON.stringify(publicUserType(api, []));
    for (const part of parts) {
        const user = JSON.stringify(part.ontology.user);
        if (user && user !== identity && user !== key)
            throw new TypeError("A combined authority must preserve each component's user requirement.");
    }
    const policy = combinePolicies(parts, api.policy);
    const ontology: OntologyIR = {
        ...api,
        types: parts.flatMap((p) => p.ontology.types),
        objectTypes: parts.flatMap((p) => p.ontology.objectTypes),
        linkTypes: parts.flatMap((p) => p.ontology.linkTypes),
        actionTypes: parts.flatMap((p) => p.ontology.actionTypes),
        functions: parts.flatMap((p) => p.ontology.functions),
        ...(policy && { policy }),
    };
    if (validate(ontology).kind === "err" || validatePolicy(ontology).length)
        throw new TypeError("Invalid combined implementation.");
    return ontology;
}
