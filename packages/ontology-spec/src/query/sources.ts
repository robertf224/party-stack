import { Expression as IRExpression } from "../ir/generated/builders.js";
import { isRelatedFromForeignKeySource, resolveRelatedLink } from "../utils/links.js";
import { equalValues } from "./operators.js";
import type {
    Expression,
    OntologyIR,
    Query,
    QueryDocument,
    QueryFrom,
    QuerySelection,
} from "../ir/generated/types.js";
import type { ObjectQuerySource } from "./ir.js";

/** Resolve link traversal into the same source and predicate used by explicit joins. */
export function resolveQuerySource(
    ir: OntologyIR,
    from: QueryFrom,
    scope: ReadonlyMap<string, ObjectQuerySource>,
    sources?: Readonly<Record<string, OntologyIR>>
): { source: ObjectQuerySource; correlation?: Expression } {
    const { source, binding } = from;
    if (!source.related) {
        if (!source.objectType) throw new Error("Query source requires an objectType or related link.");
        return { source: { ontology: source.ontology, objectType: source.objectType } };
    }
    if (source.objectType !== undefined || source.ontology !== undefined)
        throw new Error("A related source inherits its ontology and object type from the link.");
    const relation = source.related;
    if (relation.source.kind !== "localReference")
        throw new Error("A related query source must reference an ancestor row binding.");
    const owner = scope.get(relation.source.value.name);
    if (!owner) throw new Error("Unknown ancestor row binding in related query source.");
    const schema = owner.ontology ? sources?.[owner.ontology] : ir;
    const link = schema && resolveRelatedLink(schema, owner.objectType, relation.link);
    if (!schema || !link) throw new Error("Unknown or ambiguous link in related query source.");
    const forward = isRelatedFromForeignKeySource(link, owner.objectType, relation.link);
    const targetType = forward ? link.target.objectType : link.source.objectType;
    const target = schema.objectTypes.find((type) => type.name === targetType);
    const parent = schema.objectTypes.find((type) => type.name === owner.objectType);
    if (!parent || !target) throw new Error("Unknown object type in related query source.");
    return {
        source: { ontology: owner.ontology, objectType: targetType },
        correlation: IRExpression.eq({
            left: IRExpression.getAt({
                source: IRExpression.localReference({ name: binding }),
                path: forward ? [target.primaryKey] : link.foreignKey.split("."),
            }),
            right: IRExpression.getAt({
                source: relation.source,
                path: forward ? link.foreignKey.split(".") : [parent.primaryKey],
            }),
        }),
    };
}

/** Optional rewrite of the canonical sources and the local references bound to
 * them. Maps bind their own variables. Related sources lower to explicit joins
 * before any names change, so their generated correlation is rewritten too. */
export interface QuerySourceMapping {
    /** Preserve a named traversal when it still lowers to exactly the same join. */
    readonly target?: OntologyIR;
    /** Bind closed projection inputs to a row when previewing a transformation. */
    readonly input?: (name: string) => Expression;
    /** In entity mode field names are grants on source properties, not aliases. */
    readonly selection?: (name: string, mapped: Expression) => string;
    readonly source: (source: ObjectQuerySource) => ObjectQuerySource;
    readonly path: (source: ObjectQuerySource, path: readonly string[]) => string[];
}

/** Lower a validated document before planning. Literals and, by default, output aliases are untouched. */
export function resolveQuerySources(
    ir: OntologyIR,
    document: QueryDocument,
    sources?: Readonly<Record<string, OntologyIR>>,
    mapping?: QuerySourceMapping
): QueryDocument {
    type Scope = ReadonlyMap<string, ObjectQuerySource>;
    function expression(e: Expression, scope: Scope): Expression {
        const visit = (value: Expression) => expression(value, scope);
        switch (e.kind) {
            case "inputReference":
                return mapping?.input?.(e.value.name) ?? e;
            case "literal":
            case "user":
            case "contextReference":
            case "localReference":
            case "deriveEgress":
            case "uuid":
            case "now":
                return e;
            case "getAt": {
                const source = e.value.source;
                const bound = mapping && source.kind === "localReference" && scope.get(source.value.name);
                return {
                    ...e,
                    value: {
                        source: visit(source),
                        path: bound && mapping ? mapping.path(bound, e.value.path) : e.value.path,
                    },
                };
            }
            case "related":
                return { ...e, value: { ...e.value, source: visit(e.value.source) } } as Expression;
            case "lookup":
                return { ...e, value: { reference: visit(e.value.reference) } };
            case "map": {
                const inner = new Map(scope);
                inner.delete(e.value.binding);
                return {
                    ...e,
                    value: {
                        ...e.value,
                        source: visit(e.value.source),
                        body: expression(e.value.body, inner),
                    },
                };
            }
            case "createOntology":
                return e.value.inputs ? { ...e, value: { ...e.value, inputs: visit(e.value.inputs) } } : e;
            case "struct":
                return {
                    ...e,
                    value: { fields: e.value.fields.map((f) => ({ ...f, value: visit(f.value) })) },
                };
            case "exists":
                return { ...e, value: { ...e.value, query: query(e.value.query, scope) } };
            case "subscribe":
            case "not":
            case "cast":
            case "metadata":
            case "length":
                return { ...e, value: { ...e.value, expression: visit(e.value.expression) } } as Expression;
            case "case":
                return {
                    ...e,
                    value: {
                        branches: e.value.branches.map((b) => ({
                            condition: visit(b.condition),
                            result: visit(b.result),
                        })),
                        else: visit(e.value.else),
                    },
                };
            case "and":
            case "or":
            case "concat":
            case "coalesce":
                return { ...e, value: { expressions: e.value.expressions.map(visit) } };
            case "count":
                return {
                    ...e,
                    value: {
                        ...e.value,
                        ...(e.value.expression && { expression: visit(e.value.expression) }),
                        ...(e.value.where && { where: visit(e.value.where) }),
                    },
                };
            case "sum":
            case "avg":
            case "min":
            case "max":
            case "percentile":
                return {
                    ...e,
                    value: {
                        ...e.value,
                        expression: visit(e.value.expression),
                        ...(e.value.where && { where: visit(e.value.where) }),
                    },
                } as Expression;
            case "timeBucket":
                return {
                    ...e,
                    value: {
                        ...e.value,
                        expression: visit(e.value.expression),
                        ...(e.value.timeZone && { timeZone: visit(e.value.timeZone) }),
                        ...(e.value.origin && { origin: visit(e.value.origin) }),
                    },
                };
            default:
                return { ...e, value: { left: visit(e.value.left), right: visit(e.value.right) } };
        }
    }
    function selections(items: QuerySelection[], scope: Scope): QuerySelection[] {
        return items.map((item) => {
            if (item.kind === "sub")
                return { ...item, value: { ...item.value, query: query(item.value.query, scope) } };
            if (item.kind === "field") {
                const mapped = expression(item.value.expression, scope);
                const name = mapping?.selection?.(item.value.name, mapped) ?? item.value.name;
                return { ...item, value: { ...item.value, name, expression: mapped } };
            }
            return {
                ...item,
                value: {
                    branches: item.value.branches.map((b) => ({
                        condition: expression(b.condition, scope),
                        select: selections(b.select, scope),
                    })),
                    ...("else" in item.value && {
                        else: item.value.else && selections(item.value.else, scope),
                    }),
                },
            };
        });
    }
    function query(q: Query, parent: Scope): Query {
        const { source, correlation: join } = resolveQuerySource(ir, q.from, parent, sources);
        const scope = new Map([...parent, [q.from.binding, source]]);
        const where = q.where && expression(q.where, scope);
        let correlation = join && mapping ? expression(join, scope) : join;
        // Retained demand is content-addressed. Do not introduce absent
        // optional properties, including an explicit undefined ontology.
        const named =
            mapping && !join
                ? {
                      ...("ontology" in q.from.source && { ontology: source.ontology }),
                      objectType: source.objectType,
                  }
                : source;
        let from: QueryFrom = { ...q.from, source: mapping ? mapping.source(named) : source };
        if (mapping?.target && join) {
            const mappedParent = new Map(
                Array.from(parent, ([key, source]) => [key, mapping.source(source)] as const)
            );
            let target;
            try {
                target = resolveQuerySource(mapping.target, q.from, mappedParent);
            } catch {
                /* The relation was retired. Keep its explicit equality. */
            }
            if (
                target &&
                equalValues(target.source, from.source) &&
                equalValues(target.correlation, correlation)
            ) {
                from = q.from;
                correlation = undefined;
            }
        }
        const grouped = q.groupBy && mapping ? new Map(scope) : undefined;
        if (q.groupBy && grouped) grouped.delete(q.groupBy.binding);
        return {
            ...q,
            from,
            ...(correlation || where
                ? {
                      where:
                          correlation && where
                              ? IRExpression.and({ expressions: [correlation, where] })
                              : (correlation ?? where),
                  }
                : {}),
            ...(q.orderBy && {
                orderBy: q.orderBy.map((order) => ({
                    ...order,
                    expression: expression(order.expression, grouped ?? scope),
                })),
            }),
            ...(q.groupBy
                ? {
                      groupBy: {
                          ...q.groupBy,
                          keys: q.groupBy.keys.map((key) => ({
                              ...key,
                              expression: expression(key.expression, scope),
                          })),
                      },
                  }
                : {}),
            select: selections(q.select, grouped ?? scope),
        };
    }
    return { ...document, select: selections(document.select, new Map()) };
}
