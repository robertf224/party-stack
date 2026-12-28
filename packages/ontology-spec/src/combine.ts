import { exportedOntology, type ComposedModule, type ModuleNode } from "./composition.js";
import { validate, type OntologyIR, type PolicyDef, type QuerySelection } from "./ir/index.js";
import { grants } from "./query/ir.js";
import { validatePolicy } from "./query/policy.js";
import { publicUserType } from "./utils/context.js";
import type { ObjectGroup, ObjectValues } from "./subscriptions.js";

type Source = Extract<ModuleNode, { readonly ontology: OntologyIR }> & {
    readonly compose?: never;
    readonly upstream?: never;
    readonly adapter?: never;
};

function localParts(composition: ModuleNode & ComposedModule) {
    if (composition.aliases || composition.exports || composition.locals)
        throw new TypeError("Compose unprojected local implementations before selecting a public view.");
    const slots = Object.keys(composition.imports ?? {}).sort();
    if (!slots.length) throw new TypeError("Expected local implementations.");
    return slots.map((slot): Source => {
        const input = composition.bindings?.[slot];
        if (
            !input ||
            !("ontology" in input) ||
            "lexical" in input ||
            "compose" in input ||
            "adapter" in input ||
            "upstream" in input ||
            "storage" in input ||
            "history" in input
        )
            throw new TypeError("Expected an unplaced local implementation at " + slot + ".");
        if (input.exports || input.imports || input.bindings || input.locals || input.scopes)
            throw new TypeError(
                "Bind imports and project exports on the combined implementation, not " + slot + "."
            );
        if (input.migrations?.length || input.revision)
            throw new TypeError("Migrate the combined schema as a unit, including " + slot + ".");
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
function combinePolicies(parts: readonly Source[], domain?: PolicyDef): PolicyDef | undefined {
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

function managed(parts: readonly Source[]) {
    const external: ObjectGroup[] = [];
    const local: ObjectValues[] = [];
    for (const part of parts) {
        const groups: readonly ObjectGroup[] = !part.objects
            ? []
            : Array.isArray(part.objects)
              ? part.objects
              : [{ values: part.objects }];
        for (const group of groups) {
            if (group.ontology) external.push(group);
            else local.push(group.values);
        }
    }
    const values = Object.fromEntries(local.flatMap((m) => Object.entries(m)));
    return external.length
        ? [...external, ...(local.length ? [{ values }] : [])]
        : local.length
          ? values
          : undefined;
}

/** Compile to an ordinary local implementation before packaging. There is one
 * writer, receipt table, journal, policy, migration history and alarm. */
export function combineImplementations(composition: ModuleNode & ComposedModule): ModuleNode {
    const parts = localParts(composition);
    const { ontology: api } = composition;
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
    if (JSON.stringify(exportedOntology(ontology)) !== JSON.stringify(exportedOntology(api)))
        throw new TypeError("Combining implementations requires their complete disjoint surface.");
    const map = <T>(get: (p: Source) => Readonly<Record<string, T>> | undefined) => {
        const entries = parts.flatMap((p) => Object.entries(get(p) ?? {}));
        if (new Set(entries.map(([k]) => k)).size !== entries.length)
            throw new TypeError("Ambiguous implementation binding.");
        return entries.length ? Object.fromEntries(entries) : undefined;
    };
    const actions = map((p) => p.actions);
    const functions = map((p) => p.functions);
    const egress = map((p) => p.egress);
    const objects = managed(parts);
    const indexes = parts.flatMap((p) => p.indexes ?? []);
    return {
        ontology,
        ...(actions && { actions }),
        ...(functions && { functions }),
        ...(egress && { egress }),
        ...(indexes.length && { indexes }),
        ...(objects && { objects }),
    };
}
