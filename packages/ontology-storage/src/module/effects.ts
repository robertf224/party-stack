import { directInputPath, inputPath, compileRecord, recordExpression } from "@party-stack/ontology-spec";
import { queryImpact, resolveQuerySources } from "@party-stack/ontology-spec/query/ir";
import {
    bindLookupScope,
    userObjectName,
    getActionTargetType,
    resolveType,
    unwrapType,
    resolveLookupReference,
    resolveRelatedLink,
    isRelatedFromForeignKeySource,
    type LookupScope,
} from "@party-stack/ontology-spec/utils";
import type { ActionAccess, ObjectAccess } from "./access.js";
import type { Expression, ObjectEdit, OntologyIR, TypeDef } from "@party-stack/ontology-spec";

type Requirement =
    | "contextReference"
    | "user"
    | "now"
    | "uuid"
    | "createOntology"
    | "deriveEgress"
    | "subscribe";

/** An upper bound for a portable definition, never a promise about an adapter.
 * A missing access proof means that ordering must be preserved. */
export interface ActionEffects {
    readonly access?: ActionAccess;
    readonly errorCodes: readonly string[];
    readonly operations: readonly Requirement[];
}

type Action = OntologyIR["actionTypes"][number];
export function actionEffects(ir: OntologyIR, action: Action): ActionEffects {
    const operations = new Set<Requirement>();
    const visit = (value: unknown): void => {
        if (!value || typeof value !== "object") return;
        if ("kind" in value) {
            switch (value.kind) {
                case "literal":
                    return;
                case "user":
                case "now":
                case "contextReference":
                case "uuid":
                case "createOntology":
                case "deriveEgress":
                case "subscribe":
                    operations.add(value.kind);
            }
        }
        for (const child of Object.values(value)) visit(child);
    };
    for (const parameter of action.parameters) visit(parameter.defaultValue);
    for (const check of action.checks ?? []) visit(check.test);
    visit(action.program);
    const codes = new Set(action.checks?.flatMap((check) => (check.code === undefined ? [] : [check.code])));
    const rule = ir.policy?.actions?.find((r) => r.actionType === action.name);
    if (rule) visit(rule);
    const raw = access(ir, action);
    return {
        access: raw && policyAccess(ir, action.name, raw),
        errorCodes: [...codes],
        operations: [...operations],
    };
}

/** Only the authoritative interpreter can make this inference. In particular
 * an adapter's optimistic program is not evidence about the remote writes.
 * All direct object inputs count, even those only read by a lookup. */
function access(ir: OntologyIR, action: OntologyIR["actionTypes"][number]): ActionAccess | undefined {
    if (!action.program?.edits.length) return;
    const keys = new Map<string, string>();
    const reads = new Map<string, ObjectAccess>();
    const writes: ObjectAccess[] = [];
    const written = new Set<string>();
    const nested: ObjectAccess[] = [];
    const indirect = new Set<string>();
    // Parameter validation looks through containers even when the body never
    // mentions the field. Keep exact struct paths, and cover the complete
    // target for dynamic containers. A locator can read an arbitrary source.
    function reserve(type: TypeDef, path?: string[], parents = new Set<TypeDef>()): boolean {
        const resolved = resolveType(ir, type);
        if (parents.has(resolved)) return false;
        const child = (value: TypeDef, key?: string[]) =>
            reserve(value, key, new Set([...parents, resolved]));
        switch (resolved.kind) {
            case "optional":
                return child(resolved.value.type, path);
            case "struct":
                return resolved.value.fields.every((f) => child(f.type, path && [...path, f.name]));
            case "list": {
                const target = getActionTargetType(ir, resolved);
                if (target && path) {
                    nested.push({
                        objectType: target.objectType,
                        key: inputPath(path[0]!, ...path.slice(1)),
                    });
                    return true;
                }
                return child(resolved.value.elementType);
            }
            case "map":
                return child(resolved.value.valueType);
            case "union":
                return resolved.value.variants.every((v) => child(v.type));
            case "result":
                return child(resolved.value.okType) && child(resolved.value.errType);
            case "objectReference": {
                if (path)
                    nested.push({
                        objectType: resolved.value.objectType,
                        key: inputPath(path[0]!, ...path.slice(1)),
                    });
                else indirect.add(resolved.value.objectType);
                return true;
            }
            case "ontologyReference":
            case "attachment":
            case "egressReference":
            case "subscription":
                return false;
            default:
                return true;
        }
    }
    for (const param of action.parameters) {
        const ref = getActionTargetType(ir, unwrapType(param.type).type);
        if (ref) {
            keys.set(param.name, ref.objectType);
            reads.set(param.name, { objectType: ref.objectType, key: inputPath(param.name) });
        } else if (!reserve(param.type, [param.name])) return;
    }
    // Resolve the same lexical and relationship paths as the evaluator.
    // Reserve a to-one relationship by type: the referenced row may change
    // before dispatch. Never issue an optimistic read to predict its key.
    function target(e: Expression, scope: LookupScope): string | undefined {
        if (e.kind === "lookup") {
            const ref = e.value.reference;
            const result = resolveLookupReference(ir, ref, action.parameters, scope);
            if (!result) return;
            let root = ref;
            while (root.kind === "getAt") root = root.value.source;
            if (root.kind !== "inputReference") indirect.add(result.objectType);
            return result.objectType;
        }
        if (e.kind !== "related") return;
        const source = target(e.value.source, scope);
        if (!source) return;
        const link = resolveRelatedLink(ir, source, e.value.link);
        if (!link) return;
        const type = isRelatedFromForeignKeySource(link, source, e.value.link)
            ? link.target.objectType
            : link.source.objectType;
        indirect.add(type);
        return type;
    }
    function local(e: Expression, scope: LookupScope = new Map()): boolean {
        const child = (value: Expression) => local(value, scope);
        switch (e.kind) {
            case "literal":
            case "inputReference":
            case "localReference":
            case "contextReference":
            case "user":
            case "now":
            case "uuid":
                return true;
            case "lookup":
            case "related":
                return !!target(e, scope);
            case "getAt":
                return child(e.value.source);
            case "map":
                return (
                    child(e.value.source) &&
                    local(e.value.body, bindLookupScope(ir, e.value, action.parameters, scope))
                );
            case "struct":
                return e.value.fields.every((f) => child(f.value));
            case "case":
                return (
                    e.value.branches.every((b) => child(b.condition) && child(b.result)) &&
                    child(e.value.else)
                );
            case "length":
            case "cast":
            case "not":
                return child(e.value.expression);
            case "and":
            case "or":
            case "concat":
            case "coalesce":
                return e.value.expressions.every(child);
            case "eq":
            case "ne":
            case "lt":
            case "lte":
            case "gt":
            case "gte":
            case "in":
            case "contains":
            case "elementAt":
            case "like":
            case "ilike":
            case "matches":
            case "add":
            case "subtract":
            case "multiply":
            case "divide":
                return child(e.value.left) && child(e.value.right);
            default:
                return false;
        }
    }
    if (action.checks?.some((check) => !local(check.test))) return;
    if (!action.parameters.every((p) => !p.defaultValue || local(p.defaultValue))) return;
    // Reserve the union of possible writes. Evaluating the guard here
    // would require a snapshot as well as the serialized action inputs.
    type Loop = Pick<Extract<ObjectEdit, { kind: "forEach" }>["value"], "source" | "binding">;
    function collect(
        edits: readonly ObjectEdit[],
        scope: LookupScope = new Map(),
        loops: readonly Loop[] = []
    ): boolean {
        for (const step of edits) {
            if (step.kind === "forEach") {
                const { source, binding, edits: body } = step.value;
                if (
                    !local(source, scope) ||
                    !collect(body, bindLookupScope(ir, step.value, action.parameters, scope), [
                        ...loops,
                        { source, binding },
                    ])
                )
                    return false;
                continue;
            }
            if (step.kind === "if") {
                if (
                    !local(step.value.condition, scope) ||
                    !collect(step.value.then, scope, loops) ||
                    !collect(step.value.else, scope, loops)
                )
                    return false;
                continue;
            }
            if (step.kind !== "deleteObject" && !step.value.values.every((v) => local(v.value, scope)))
                return false;
            if (step.kind === "createObject") {
                const type = ir.objectTypes.find((t) => t.name === step.value.objectType);
                if (!type) return false;
                const ids = step.value.values.filter((v) => v.property[0] === type.primaryKey);
                const id = ids[0];
                // Unknown or generated keys reserve this type. Expressions
                // evaluated from input alone can retain a precise identity.
                if (ids.length !== 1 || id?.property.length !== 1) {
                    writes.push({ objectType: type.name });
                    continue;
                }
                // The same map evaluator used by expressions can derive a flat
                // set of keys from a list of inputs. Nested lists would need
                // flattening and may have unbounded fanout, so reserve the type.
                if (loops.length > 1) {
                    writes.push({ objectType: type.name });
                    continue;
                }
                const key: Expression = loops[0]
                    ? { kind: "map", value: { ...loops[0], body: id.value } }
                    : id.value;
                try {
                    compileRecord(recordExpression({ key }));
                    writes.push({ objectType: type.name, key });
                    if (key.kind === "inputReference" && keys.get(key.value.name) === type.name)
                        written.add(key.value.name);
                } catch {
                    writes.push({ objectType: type.name });
                }
            } else {
                const name = step.value.object.name;
                const target = keys.get(name);
                if (!target) return false;
                if (!written.has(name)) writes.push({ objectType: target, key: inputPath(name) });
                written.add(name);
            }
        }
        return true;
    }
    if (!collect(action.program.edits)) return;
    for (const name of written) reads.delete(name);
    const precise = [...reads.values(), ...nested].filter((r) => !indirect.has(r.objectType));
    return { reads: [...precise, ...Array.from(indirect, (objectType) => ({ objectType }))], writes };
}

// Resolve and analyze a view's grants once, even on a backend with many
// actions. Cache only the schema analysis, never an access decision or user.
type GrantReads = Map<string, string[][]>;
const grantsByType = new WeakMap<OntologyIR, GrantReads | null>();
function grantReads(ir: OntologyIR) {
    const previous = grantsByType.get(ir);
    if (previous !== undefined) return previous;
    const grants: GrantReads = new Map();
    if (ir.policy)
        for (const selection of resolveQuerySources(ir, ir.policy.objects).select) {
            const grant = queryImpact(ir, selection);
            if (grant.external) {
                grantsByType.set(ir, null);
                return null;
            }
            const root = selection.kind === "sub" ? selection.value.query.from.source.objectType : undefined;
            // owner = user() can only change the visibility of the same row.
            // A bounded window, a join or another occurrence of a type can
            // affect a different key, so reserve all dependent rows.
            const reads = [...grant.dependencies].filter(
                (t) => t !== root || !grant.perKey || grant.occurrences.get(t) !== 1
            );
            if (!reads.length) continue;
            for (const t of grant.dependencies) {
                const groups = grants.get(t);
                if (groups) groups.push(reads);
                else grants.set(t, [reads]);
            }
        }
    grantsByType.set(ir, grants);
    return grants;
}

/** Widen the receiver's proof with the reads required by the current
 * authorization layer. An adapter prediction is never a proof. */
export function policyAccess(
    ir: OntologyIR,
    name: string,
    access: ActionAccess,
    visible?: OntologyIR
): ActionAccess | undefined {
    const rule = ir.policy?.actions?.find((r) => r.actionType === name);
    if (ir.policy && !rule) return;
    const reserved = new Set<string>();
    const account = userObjectName(ir);
    if (account) reserved.add(account);
    const bound = new Set(rule?.bind?.map((b) => b.parameter));
    const all = [...access.reads, ...access.writes];
    if (visible || bound.size) {
        const exposed = visible?.actionTypes.find((a) => a.name === name);
        for (const { key } of all) {
            if (!key) continue;
            // Never publish private key literals or trust a caller-supplied
            // value for a parameter that the policy will replace.
            const root = directInputPath(key)?.[0];
            if (!root || bound.has(root) || (visible && !exposed?.parameters.some((p) => p.name === root)))
                return;
        }
    }
    if (rule) {
        const check = queryImpact(ir, rule);
        if (check.external) return;
        for (const t of check.dependencies) reserved.add(t);
        const grants = grantReads(ir);
        if (!grants) return;
        for (const objectType of new Set(all.map((a) => a.objectType)))
            for (const group of grants.get(objectType) ?? [])
                for (const dependency of group) reserved.add(dependency);
    }
    const reads = access.reads.filter((r) => !reserved.has(r.objectType));
    for (const objectType of reserved) reads.push({ objectType });
    if (
        visible &&
        [...reads, ...access.writes].some(
            ({ objectType }) => !visible.objectTypes.some((t) => t.name === objectType)
        )
    )
        return;
    return { reads, writes: access.writes };
}
