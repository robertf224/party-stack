import { o, type OntologyIR } from "@party-stack/ontology-spec";
import { resolveQuerySources, selectedProperty, exists, and } from "@party-stack/ontology-spec/query/ir";
import { fieldValues, filterOperand, isComparison, rebindFilter } from "@party-stack/ontology-storage";
import { Predicate } from "effect";
import type { Expression, QueryDocument, QuerySelection } from "@party-stack/ontology-spec";
import type { Filter, Query as Scan } from "@party-stack/ontology-storage";

/** Physical scans order every value, whereas logical ordered comparisons require
 * compatible, present operands. Keep only filter terms with identical semantics in
 * both models: ordered comparisons qualify only between lengths and numbers.
 */
function restriction(filter: Filter): { expression?: Filter; exact: boolean } {
    if (filter.kind === "and" || filter.kind === "or") {
        const children = filter.value.expressions.map(restriction);
        if (filter.kind === "or" && children.some((p) => !p.exact)) return { exact: false };
        return {
            expression: o.Expression[filter.kind]({
                expressions: children.flatMap((p) => (p.expression ? [p.expression] : [])),
            }),
            exact: children.every((p) => p.exact),
        };
    }
    if (filter.kind === "not") {
        const child = restriction(filter.value.expression);
        return child.exact && child.expression
            ? { expression: o.Expression.not({ expression: child.expression }), exact: true }
            : { exact: false };
    }
    if (isComparison(filter) && filter.kind !== "eq" && filter.kind !== "ne") {
        const counted = [filter.value.left, filter.value.right].every((e) => {
            const operand = filterOperand(e);
            return (
                operand?.kind === "length" ||
                (operand?.kind === "literal" && typeof operand.value === "number")
            );
        });
        return counted ? { expression: filter, exact: true } : { exact: false };
    }
    return { expression: filter, exact: true };
}

/** Start a point read at its requested key. A child reached through an
 * unwindowed collection has a grant exactly when some qualifying parent
 * witnesses it. Keep every original predicate. Windows, singletons and
 * grants choosing fields in the parent scope stay in their original order. */
function pointGrants(items: readonly QuerySelection[], objectType: string): QuerySelection[] {
    return items.flatMap((root): QuerySelection[] => {
        if (root.kind !== "sub" || root.value.cardinality !== "many") return [root];
        const parent = root.value.query;
        if (
            parent.from.source.objectType === objectType ||
            parent.from.source.ontology ||
            parent.groupBy ||
            parent.page ||
            parent.from.source.related
        )
            return [root];
        const lifted: QuerySelection[] = [];
        const remaining = parent.select.filter((item) => {
            if (item.kind !== "sub" || item.value.cardinality !== "many") return true;
            const child = item.value.query;
            if (
                child.from.source.objectType !== objectType ||
                child.from.source.ontology ||
                child.from.source.related ||
                child.groupBy ||
                child.page ||
                child.from.binding === parent.from.binding ||
                child.where?.kind !== "eq" ||
                !child.select.every(
                    (col) =>
                        col.kind === "field" &&
                        selectedProperty(col.value.expression)?.binding === child.from.binding
                )
            )
                return true;
            const { left, right } = child.where.value;
            const bindings = new Set([selectedProperty(left)?.binding, selectedProperty(right)?.binding]);
            if (!bindings.has(parent.from.binding) || !bindings.has(child.from.binding)) return true;
            const where = exists({
                from: parent.from,
                where: parent.where ? and(parent.where, child.where) : child.where,
                select: [],
            });
            lifted.push({
                ...item,
                value: { ...item.value, query: { from: child.from, where, select: child.select } },
            });
            return false;
        });
        if (!lifted.length) return [root];
        return [...lifted, { ...root, value: { ...root.value, query: { ...parent, select: remaining } } }];
    });
}

/** One independently narrowed path per grant site. Narrowing an ancestor of the
 * same type must not remove a different grant reached through its descendants.
 * Windows and singular cardinality are semantic barriers, not planner hints.
 */
export function authorizationPlans(
    document: QueryDocument,
    objectType: string,
    scan: Scan,
    singleDocument = false,
    primaryKey?: string
): QueryDocument[] {
    const paths = (items: readonly QuerySelection[]): QuerySelection[][] =>
        items.flatMap((item): QuerySelection[][] => {
            if (item.kind === "field") return [];
            if (item.kind === "selectCase") {
                const result: QuerySelection[][] = [];
                for (const [index, branch] of item.value.branches.entries()) {
                    for (const path of paths(branch.select))
                        result.push([
                            {
                                ...item,
                                value: {
                                    ...item.value,
                                    branches: item.value.branches.map((b, i) => ({
                                        ...b,
                                        select: i === index ? path : [],
                                    })),
                                    else: [],
                                },
                            },
                        ]);
                }
                for (const path of paths(item.value.else ?? []))
                    result.push([
                        {
                            ...item,
                            value: {
                                ...item.value,
                                branches: item.value.branches.map((b) => ({ ...b, select: [] })),
                                else: path,
                            },
                        },
                    ]);
                return result;
            }
            const query = item.value.query;
            if (query.from.source.ontology) return [];
            const result: QuerySelection[][] = [];
            if (query.from.source.objectType === objectType) {
                const restricted =
                    scan.where && !query.page && item.value.cardinality !== "one"
                        ? restriction(scan.where).expression
                        : undefined;
                result.push([
                    {
                        ...item,
                        value: {
                            ...item.value,
                            query: {
                                ...query,
                                where: restricted
                                    ? query.where
                                        ? o.Expression.and({
                                              expressions: [
                                                  query.where,
                                                  rebindFilter(restricted, query.from.binding),
                                              ],
                                          })
                                        : rebindFilter(restricted, query.from.binding)
                                    : query.where,
                            },
                        },
                    },
                ]);
            }
            for (const path of paths(query.select))
                result.push([
                    {
                        ...item,
                        value: { ...item.value, query: { ...query, select: path } },
                    },
                ]);
            return result;
        });
    const point = primaryKey && fieldValues(scan.where, [primaryKey])?.length === 1;
    const plans = paths(point ? pointGrants(document.select, objectType) : document.select).map((select) => ({
        ...document,
        select,
    }));
    const grant = plans.length === 1 ? plans[0]?.select[0] : undefined;
    if (!singleDocument || grant?.kind !== "sub") return plans;
    const { query, cardinality } = grant.value;
    const { after, limit } = scan;
    const offset = scan.offset ?? 0;
    // The view unions grants and applies the caller's offset after masking. Only
    // a single flat grant can supply that entire ordered range on its own: the rows
    // right after the cursor, or from the start without one. Its cursor and bound count
    // only rows the grant's filter accepts, and compare only fields the caller may order by.
    if (
        query.from.source.objectType !== objectType ||
        query.from.source.related ||
        query.page ||
        query.orderBy?.length ||
        query.groupBy ||
        cardinality === "one" ||
        query.select.some((selection) => selection.kind !== "field") ||
        !scan.orderBy?.length ||
        scan.orderBy.some((order) => order.field.path.length !== 1) ||
        (limit === undefined && !after) ||
        (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) ||
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        !Number.isSafeInteger(offset + (limit ?? 0)) ||
        (scan.where && !restriction(scan.where).exact)
    )
        return plans;
    const source = o.Expression.localReference({ name: query.from.binding });
    const orderBy = scan.orderBy.map(({ field, direction, nulls }) => ({
        expression: o.Expression.getAt({ source, path: [...field.path] }),
        direction,
        nulls,
    }));
    return [
        {
            ...document,
            select: [
                {
                    ...grant,
                    value: {
                        ...grant.value,
                        query: {
                            ...query,
                            orderBy,
                            page: {
                                ...(after ? { after: { values: [...after.values], key: after.key } } : {}),
                                ...(limit !== undefined ? { limit: offset + limit } : {}),
                            },
                        },
                    },
                },
            ],
        },
    ];
}

/** Only grants reaching this type can affect its rows. Keep all of each
 * granting path's filters, conditions and nested reads. Choices made here
 * narrow invalidations, never the permissions themselves. */
export function policyDependencies(ir: OntologyIR, objectType: string): readonly string[] {
    return grantImpact(ir, objectType).types;
}

/** In the absence of a change to any other input, can a write to T
 * affect a different row of T? A second reference, lookup or bounded
 * selection can transfer a grant, so re-evaluate the whole type. */
export function grantImpact(ir: OntologyIR, objectType: string) {
    let perKey = true;
    let occurrences = 0;
    const known = new Set(ir.objectTypes.map((type) => type.name));
    const dependencies = new Set<string>([objectType]);
    function visit(value: unknown): void {
        if (!Predicate.isObject(value)) return;
        if ("kind" in value && value.kind === "literal") return;
        if (
            ("kind" in value && value.kind === "lookup") ||
            ("link" in value && Predicate.isString(value.link)) ||
            ("cardinality" in value && value.cardinality === "one") ||
            ("page" in value && value.page) ||
            ("groupBy" in value && value.groupBy)
        )
            perKey = false;
        if ("objectType" in value && value.objectType === objectType) occurrences++;
        // A lookup's target is determined by expression typing. Conservatively
        // include every local type until dependency analysis tracks those types.
        if ("kind" in value && value.kind === "lookup") for (const type of known) dependencies.add(type);
        if ("objectType" in value && Predicate.isString(value.objectType) && known.has(value.objectType))
            dependencies.add(value.objectType);
        if ("link" in value && Predicate.isString(value.link))
            for (const link of ir.linkTypes)
                if (link.source.name === value.link || link.target.name === value.link) {
                    dependencies.add(link.source.objectType);
                    dependencies.add(link.target.objectType);
                }
        for (const child of Object.values(value)) {
            if (Array.isArray(child)) child.forEach(visit);
            else visit(child);
        }
    }

    if (ir.policy) {
        const resolved = resolveQuerySources(ir, ir.policy.objects);
        for (const plan of authorizationPlans(resolved, objectType, {})) {
            occurrences = 0;
            visit(plan);
            if (occurrences !== 1) perKey = false;
        }
    }
    return { types: [...dependencies], perKey };
}
