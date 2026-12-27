import { selectedProperty, validatePolicy } from "@party-stack/ontology-spec/query/ir";
import { resolveType } from "@party-stack/ontology-spec/utils";
import type { bulkLoadOntologyEntities } from "@osdk/client.unstable";
import type { Expression, ModuleRelease, ObjectTypeDef, OntologyIR, Query } from "@party-stack/ontology-spec";

// Narrow projection of the ontology metadata service response. Property IDs
// in a modification are distinct from API names and from resource IDs.
type Response = Awaited<ReturnType<typeof bulkLoadOntologyEntities>>;
type ObjectMetadata = NonNullable<NonNullable<Response["objectTypes"][number]>["objectType"]>;
type PropertyMetadata = ObjectMetadata["propertyTypes"][string];
type ObjectBinding = Pick<ObjectMetadata, "rid" | "apiName" | "primaryKeys" | "redacted"> & {
    propertyTypes: Record<
        string,
        Pick<PropertyMetadata, "id" | "rid" | "apiName"> & {
            type: Pick<PropertyMetadata["type"], "type">;
        }
    >;
};

type Expected = { userId: true } | { constant: string | boolean };
type Predicate = { field: string; equals: Expected } | { all: Predicate[] } | { any: Predicate[] };

type Reason = "identity" | "shape" | "filter" | "visibility" | "hidden";
export type FoundryObjectPolicyPlan = {
    readonly release: string;
    readonly ontologyRid: string;
    readonly objectType: string;
} & (
    | { readonly kind: "unsupported"; readonly reason: Reason }
    | {
          readonly kind: "rowFilter";
          readonly objectTypeRid: string;
          readonly primaryKey: string;
          readonly properties: readonly { name: string; rid: string }[];
          readonly predicate: Predicate;
      }
);

function condition(
    ir: OntologyIR,
    object: ObjectTypeDef,
    binding: string,
    exp: Expression
): Predicate | undefined {
    if (exp.kind === "and" || exp.kind === "or") {
        const children: Predicate[] = [];
        for (const e of exp.value.expressions) {
            const filter = condition(ir, object, binding, e);
            if (!filter) return;
            children.push(filter);
        }
        if (children.length < 2) return children[0];
        return exp.kind === "and" ? { all: children } : { any: children };
    }
    if (exp.kind !== "eq") return;
    const { left, right } = exp.value;
    const property = selectedProperty(left);
    const field = property ?? selectedProperty(right);
    if (!field || field.binding !== binding) return;
    const prop = object.properties.find((p) => p.name === field.property);
    if (!prop) return;
    const type = resolveType(ir, prop.type);
    const scalar = type.kind === "optional" ? resolveType(ir, type.value.type) : type;
    const value = property ? right : left;
    if (value.kind === "contextReference" && value.value.name === "user" && scalar.kind === "string") {
        const ctx = ir.context?.type && resolveType(ir, ir.context.type);
        const user = ctx?.kind === "struct" && ctx.value.fields.find((f) => f.name === "user");
        if (user && resolveType(ir, user.type).kind === "string")
            return { field: prop.name, equals: { userId: true } };
    }
    if (value.kind !== "literal") return;
    const constant = value.value.value;
    if (
        (typeof constant === "string" && scalar.kind === "string") ||
        (typeof constant === "boolean" && scalar.kind === "boolean")
    )
        return { field: prop.name, equals: { constant } };
}

// A row filter is safe to consider only if every grant releases the entire
// object. A partial projection, even on one arm of a union, needs a different
// property security policy. Never render it as a broader object grant.
function whole(object: ObjectTypeDef, query: Query) {
    const selected = new Set([object.primaryKey]);
    for (const selection of query.select) {
        if (selection.kind !== "field") return false;
        const field = selectedProperty(selection.value.expression);
        if (field?.binding !== query.from.binding) return false;
        selected.add(field.property);
    }
    return object.properties.every((p) => selected.has(p.name));
}
const rid = (value: string | undefined): value is string =>
    !!value && /^ri\.[\w-]+\.[\w-]*\.[\w-]+\.[\w.-]+$/.test(value);
export function planObjectPolicies(release: ModuleRelease, ontologyRid: string): FoundryObjectPolicyPlan[] {
    const ir = release.manifest.ontology;
    if (!ir.policy) return [];
    const roots = ir.policy.objects.select;
    const simple =
        !validatePolicy(ir).length &&
        roots.every(
            (r) =>
                r.kind === "sub" &&
                r.value.cardinality === "many" &&
                r.value.query.from.source.objectType &&
                !r.value.query.from.source.ontology &&
                !r.value.query.from.source.related &&
                !r.value.query.page &&
                !r.value.query.groupBy &&
                !r.value.query.orderBy?.length &&
                r.value.query.accuracy !== "approximate"
        );
    return ir.objectTypes.map((object): FoundryObjectPolicyPlan => {
        const common = { release: release.id, ontologyRid, objectType: object.name };
        const reject = (reason: Reason): FoundryObjectPolicyPlan => ({
            ...common,
            kind: "unsupported",
            reason,
        });
        if (!simple) return reject("shape");
        const grants = roots.flatMap((r) =>
            r.kind === "sub" && r.value.query.from.source.objectType === object.name ? [r.value.query] : []
        );
        if (!grants.length) return reject("hidden");
        const alternatives: Predicate[] = [];
        for (const grant of grants) {
            if (!whole(object, grant)) return reject("visibility");
            const predicate = grant.where && condition(ir, object, grant.from.binding, grant.where);
            if (!predicate) return reject("filter");
            alternatives.push(predicate);
        }
        if (!rid(object.id) || !rid(ontologyRid) || (rid(ir.id) && ir.id !== ontologyRid))
            return reject("identity");
        const properties: { name: string; rid: string }[] = [];
        const ids = new Set<string>();
        for (const property of object.properties) {
            if (!rid(property.id) || ids.has(property.id)) return reject("identity");
            ids.add(property.id);
            properties.push({ name: property.name, rid: property.id });
        }
        return {
            ...common,
            kind: "rowFilter",
            objectTypeRid: object.id,
            primaryKey: object.primaryKey,
            properties,
            predicate: alternatives.length === 1 ? alternatives[0]! : { any: alternatives },
        };
    });
}

// The generated draft is a fragment for a new primary-key group. An
// existing datasource can have stricter markings and extra property groups.
// Never turn this into a replacement of an installed policy.
type Operand =
    | { type: "property"; property: string }
    | { type: "userProperty"; userProperty: { type: "userId"; userId: Record<string, never> } }
    | {
          type: "constant";
          constant: { type: "string"; string: string } | { type: "boolean"; boolean: boolean };
      };
type Condition =
    | { type: "comparison"; comparison: { operator: "EQUAL"; left: Operand; right: Operand } }
    | { type: "and"; and: { conditions: Condition[] } }
    | { type: "or"; or: { conditions: Condition[] } };

/** Local draft only. This is a single group for a fresh object data source.
 * The caller supplies trusted OMS metadata and explicit mandatory markings.
 * Foundry Viewer grants, existing policies and edit policies remain separate. */
export function draftFoundryObjectPolicy(
    plan: Extract<FoundryObjectPolicyPlan, { kind: "rowFilter" }>,
    binding: {
        ontologyRid: string;
        object: ObjectBinding;
        user: "foundryUserId";
        additionalMandatory: { markings: readonly string[]; assumedMarkings: readonly string[] };
    }
) {
    const { object, additionalMandatory } = binding;
    if (
        binding.ontologyRid !== plan.ontologyRid ||
        binding.user !== "foundryUserId" ||
        object.redacted ||
        object.rid !== plan.objectTypeRid ||
        object.apiName !== plan.objectType ||
        object.primaryKeys.length !== 1 ||
        Object.keys(object.propertyTypes).length !== plan.properties.length
    )
        throw new TypeError("Incomplete or mismatched Foundry policy binding.");
    const fields = new Map<string, ObjectBinding["propertyTypes"][string]>();
    const ids = new Set<string>();
    for (const { name, rid } of plan.properties) {
        const property = Object.hasOwn(object.propertyTypes, rid) ? object.propertyTypes[rid] : undefined;
        if (
            !property ||
            property.rid !== rid ||
            property.apiName !== name ||
            !property.id ||
            ids.has(property.id) ||
            fields.has(name)
        )
            throw new TypeError("Missing, ambiguous or changed Foundry property identity.");
        ids.add(property.id);
        fields.set(name, property);
    }
    if (fields.get(plan.primaryKey)?.rid !== object.primaryKeys[0])
        throw new TypeError("Foundry primary key changed.");
    const generate = (p: Predicate): Condition => {
        if ("all" in p) return { type: "and", and: { conditions: p.all.map(generate) } };
        if ("any" in p) return { type: "or", or: { conditions: p.any.map(generate) } };
        const prop = fields.get(p.field);
        const rhs = p.equals;
        const expected = "userId" in rhs ? "string" : typeof rhs.constant;
        if (!prop || prop.type.type !== expected) throw new TypeError("Foundry comparison type changed.");
        const field: Operand = { type: "property", property: prop.id };
        if ("userId" in rhs)
            return {
                type: "comparison",
                comparison: {
                    operator: "EQUAL",
                    left: { type: "userProperty", userProperty: { type: "userId", userId: {} } },
                    right: field,
                },
            };
        const value = rhs.constant;
        const constant: Operand = {
            type: "constant",
            constant:
                typeof value === "string"
                    ? { type: "string", string: value }
                    : { type: "boolean", boolean: value },
        };
        return { type: "comparison", comparison: { operator: "EQUAL", left: field, right: constant } };
    };
    return {
        properties: [...ids],
        type: { type: "primaryKey" as const, primaryKey: {} },
        security: {
            type: "granular" as const,
            granular: {
                viewPolicy: {
                    additionalMandatory: {
                        markings: [...additionalMandatory.markings],
                        assumedMarkings: [...additionalMandatory.assumedMarkings],
                    },
                    granularPolicyCondition: generate(plan.predicate),
                },
            },
        },
    };
}
