import { visibleChecks } from "./checks.js";
import { planTemporalQuery } from "./query/temporal.js";
import { analyzeQueryDocument, selectedProperty } from "./query/validate.js";
import { resolveType } from "./utils/types.js";
import type { ActionParameterDef, OntologyIR, QueryDocument, TypeDef } from "./ir/index.js";

// A flat object read preserves the source key, even across a filter, page
// or rename. A one-dimensional group can use its selected grouping field.
// Never infer identity from an arbitrary field named "id".
export function inferredKey(ir: OntologyIR, document: QueryDocument) {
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

export function actionParameters(ir: OntologyIR, name: string) {
    const action = ir.actionTypes.find((a) => a.name === name);
    if (!action) throw new TypeError("Unknown subscription action " + name + ".");
    const bound = ir.policy?.actions?.find((a) => a.actionType === name)?.bind;
    return bound?.length
        ? {
              ...action,
              parameters: action.parameters.filter((p) => !bound.some((b) => b.parameter === p.name)),
              ...(action.checks && {
                  checks: visibleChecks(
                      action.checks,
                      new Set(
                          action.parameters
                              .filter((p) => !bound.some((b) => b.parameter === p.name))
                              .map((p) => p.name)
                      )
                  ),
              }),
          }
        : action;
}

export function checkArguments(
    ir: OntologyIR,
    parameters: readonly ActionParameterDef[],
    fields: ReadonlyMap<string, TypeDef | undefined>,
    key?: string
) {
    for (const [name, source] of fields) {
        if (!source || (name !== key && !parameters.some((p) => p.name === name)))
            throw new TypeError("Unexpected subscription field " + name + ".");
    }
    for (const parameter of parameters) {
        const source = fields.get(parameter.name);
        if (
            source
                ? !compatible(ir, source, parameter.type)
                : !parameter.defaultValue && resolveType(ir, parameter.type).kind !== "optional"
        )
            throw new TypeError("Missing or incompatible subscription parameter " + parameter.name + ".");
    }
}

export function analyzeFields(ir: OntologyIR, query: QueryDocument) {
    const root = query.select[0];
    if (query.select.length !== 1 || root?.kind !== "sub" || root.value.cardinality !== "many")
        throw new TypeError("An entry trigger needs one many-row query.");
    if (root.value.query.accuracy === "approximate")
        throw new TypeError("A subscription needs an exact query.");
    const snapshot = planTemporalQuery(query)?.snapshot(0) ?? query;
    const { issues, expressionTypes } = analyzeQueryDocument(ir, snapshot);
    if (issues.length) throw new TypeError("Invalid subscription query. " + issues[0]!.message);
    const fields = new Map<string, TypeDef | undefined>();
    for (const item of root.value.query.select) {
        if (item.kind !== "field" || item.value.ensureContent)
            throw new TypeError("Select the key and action parameters as fields.");
        const { name, expression } = item.value;
        fields.set(name, expressionTypes.get(expression));
    }
    return { root: root.value, fields };
}

export function analyzeRows(
    ir: OntologyIR,
    query: QueryDocument,
    key: string,
    parameters: readonly ActionParameterDef[]
) {
    const { root, fields } = analyzeFields(ir, query);
    checkArguments(ir, parameters, fields, key);
    const id = fields.get(key);
    const keyType = id && underlying(ir, id).kind;
    if (keyType !== "string" && keyType !== "integer")
        throw new TypeError("Select a required string or integer key for the subscription.");
    return { root, keyType };
}
