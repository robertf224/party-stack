import { planTemporalQuery } from "./query/temporal.js";
import { compileQuery, type TypedQuery } from "./query/typed.js";
import { analyzeQueryDocument, selectedProperty } from "./query/validate.js";
import { resolveType } from "./utils/types.js";
import type { TypedOntology } from "./author.js";
import type { OntologyIR, QueryDocument, TypeDef } from "./ir/index.js";
import type { OntologyDefinition } from "./model.js";

/** Each row of the selected relation is one invocation. The selected field
 * names are the action parameters. Only the identity can be extra. */
export interface ModuleAutomation {
    readonly kind: "onEnter";
    readonly query: QueryDocument;
    readonly key: string;
    readonly action: string;
}
export type ModuleAutomations = Readonly<Record<string, ModuleAutomation>>;

type Keys<R> = { [K in keyof R & string]: R[K] extends string | number ? K : never }[keyof R & string];
interface AutomationScope<O extends OntologyDefinition> {
    onEnter<R, A extends keyof O["actionTypes"] & string, K extends Keys<R>>(
        this: void,
        query: TypedQuery<R[]>,
        effect: { readonly key?: K; readonly action: A } & (R extends O["actionTypes"][A]["parameters"]
            ? Exclude<keyof R, K | keyof O["actionTypes"][A]["parameters"]> extends never
                ? unknown
                : never
            : never)
    ): ModuleAutomation;
}
export type AutomationFactory<IR> =
    IR extends TypedOntology<infer O extends OntologyDefinition>
        ? (scope: AutomationScope<O>) => ModuleAutomations
        : never;

// A flat object read preserves the source key, even across a filter, page
// or rename. A one-dimensional group can use its selected grouping field.
// Never infer identity from an arbitrary field named "id".
function inferredKey(ir: OntologyIR, document: QueryDocument) {
    const root = document.select[0];
    if (root?.kind !== "sub") return;
    const { from, groupBy, select } = root.value.query;
    const binding = groupBy?.binding ?? from.binding;
    const field = groupBy
        ? groupBy.keys.length === 1
            ? groupBy.keys[0]?.name
            : undefined
        : !from.source.ontology && ir.objectTypes.find((o) => o.name === from.source.objectType)?.primaryKey;
    if (!field) return;
    const names = select.flatMap((item) => {
        if (item.kind !== "field") return [];
        const exists = selectedProperty(item.value.expression);
        return exists?.binding === binding && exists.property === field ? [item.value.name] : [];
    });
    if (names.length === 1) return names[0];
}

export function automationScope(ir: OntologyIR): AutomationScope<OntologyDefinition> {
    return {
        onEnter(query, { key, action }) {
            const document = compileQuery(query, { ir }).document;
            const identity = key ?? inferredKey(ir, document);
            if (!identity) throw new TypeError("Select a unique key for the automation.");
            return { kind: "onEnter", query: document, key: identity, action };
        },
    };
}

// Object references on the wire carry the primary key. The receiver still
// checks constraints, object visibility and submission criteria on each call.
function underlying(ir: OntologyIR, type: TypeDef) {
    const resolved = resolveType(ir, type);
    if (resolved.kind !== "objectReference") return resolved;
    const object = ir.objectTypes.find((t) => t.name === resolved.value.objectType);
    const key = object?.properties.find((p) => p.name === object.primaryKey);
    if (!key) throw new TypeError("Unknown object reference target.");
    return resolveType(ir, key.type);
}

function compatible(ir: OntologyIR, source: TypeDef, target: TypeDef): boolean {
    const a = underlying(ir, source);
    const b = underlying(ir, target);
    if (b.kind === "optional") return compatible(ir, a.kind === "optional" ? a.value.type : a, b.value.type);
    if (a.kind === "list" && b.kind === "list")
        return compatible(ir, a.value.elementType, b.value.elementType);
    return a.kind === b.kind || (a.kind === "integer" && (b.kind === "double" || b.kind === "float"));
}

/** Validate authored and decoded releases alike. No code runs while planning a trigger. */
export function analyzeAutomation(ir: OntologyIR, rule: ModuleAutomation) {
    const { query, key, action: name } = rule;
    const action = ir.actionTypes.find((a) => a.name === name);
    if (!action) throw new TypeError("Unknown automation action " + name + ".");
    const root = query.select[0];
    if (
        rule.kind !== "onEnter" ||
        query.inputs?.length ||
        query.select.length !== 1 ||
        root?.kind !== "sub" ||
        root.value.cardinality !== "many"
    )
        throw new TypeError("An entry trigger needs one many-row query without inputs.");
    if (root.value.query.accuracy === "approximate")
        throw new TypeError("An automation needs an exact query.");
    const snapshot = planTemporalQuery(query)?.snapshot(0) ?? query;
    const { issues, expressionTypes } = analyzeQueryDocument(ir, snapshot);
    if (issues.length) throw new TypeError("Invalid automation query. " + issues[0]!.message);
    const fields = new Map<string, TypeDef>();
    for (const item of root.value.query.select) {
        if (item.kind !== "field" || item.value.ensureContent)
            throw new TypeError("Select the key and action parameters as fields.");
        const { name, expression } = item.value;
        const result = expressionTypes.get(expression);
        if (!result || (name !== key && !action.parameters.some((p) => p.name === name)))
            throw new TypeError("Unexpected automation field " + name + ".");
        fields.set(name, result);
    }
    const id = fields.get(key);
    const keyType = id && underlying(ir, id).kind;
    if (keyType !== "string" && keyType !== "integer")
        throw new TypeError("Select a required string or integer key for the automation.");
    for (const parameter of action.parameters) {
        const source = fields.get(parameter.name);
        if (
            source
                ? !compatible(ir, source, parameter.type)
                : !parameter.defaultValue && resolveType(ir, parameter.type).kind !== "optional"
        )
            throw new TypeError("Missing or incompatible automation parameter " + parameter.name + ".");
    }
    return { root: root.value, action, keyType };
}
