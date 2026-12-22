import { Expression as IRExpression, type OntologyIR } from "@party-stack/ontology-spec";
import { resolveQuerySources, selectedProperty, exists, and } from "@party-stack/ontology-spec/query/ir";
import { fieldValues, filterOperand, isComparison, rebindFilter } from "@party-stack/ontology-storage";
import { Predicate } from "effect";
import type { QueryDocument, QuerySelection } from "@party-stack/ontology-spec";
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
            expression: {
                kind: filter.kind,
                value: {
                    expressions: children.flatMap((p) => (p.expression ? [p.expression] : [])),
                },
            },
            exact: children.every((p) => p.exact),
        };
    }
    if (filter.kind === "not") {
        const child = restriction(filter.value.expression);
        return child.exact && child.expression
            ? { expression: IRExpression.not({ expression: child.expression }), exact: true }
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

// Keep the same bound as small row-key lookups. Larger probes use the
// original set-oriented policy plan, including all grants and windows.
export const grantKeyLimit = 256;

/** An unwindowed, directly correlated collection with only child fields.
 * Both the point-read rewrite and feed invalidation need this proof. */
function childGrant(root: QuerySelection, item: QuerySelection, objectType: string) {
    if (
        root.kind !== "sub" ||
        root.value.cardinality !== "many" ||
        item.kind !== "sub" ||
        item.value.cardinality !== "many"
    )
        return;
    const parent = root.value.query;
    const child = item.value.query;
    if (
        !parent.from.source.objectType ||
        parent.from.source.objectType === objectType ||
        parent.from.source.ontology ||
        parent.from.source.related ||
        parent.groupBy ||
        parent.page ||
        child.from.source.objectType !== objectType ||
        child.from.source.ontology ||
        child.from.source.related ||
        child.groupBy ||
        child.page ||
        child.from.binding === parent.from.binding ||
        child.where?.kind !== "eq" ||
        !child.select.every(
            (col) =>
                col.kind === "field" && selectedProperty(col.value.expression)?.binding === child.from.binding
        )
    )
        return;
    const a = selectedProperty(child.where.value.left);
    const b = selectedProperty(child.where.value.right);
    const [outer, inner] = a?.binding === parent.from.binding ? [a, b] : [b, a];
    if (outer?.binding !== parent.from.binding || inner?.binding !== child.from.binding) return;
    return {
        parent: parent.from.source.objectType,
        parentField: outer.property,
        childField: inner.property,
        condition: child.where,
    };
}

/** A parent row returned by the policy is evidence for the child grant
 * only when there is no other way to see that parent. Count grant sites
 * (including conditional ones), not predicate reads such as EXISTS. */
export function inheritedGrants(document: QueryDocument, primaryKeys: ReadonlyMap<string, string>) {
    const sites = new Map<string, number>();
    const count = (items: readonly QuerySelection[]) => {
        for (const item of items) {
            if (item.kind === "selectCase") {
                for (const branch of item.value.branches) count(branch.select);
                count(item.value.else ?? []);
            } else if (item.kind === "sub") {
                const source = item.value.query.from.source;
                if (source.objectType && !source.ontology)
                    sites.set(source.objectType, (sites.get(source.objectType) ?? 0) + 1);
                count(item.value.query.select);
            }
        }
    };
    count(document.select);
    const result = new Map<string, { parent: string; field: string }>();
    for (const root of document.select) {
        if (root.kind !== "sub") continue;
        for (const child of root.value.query.select) {
            const type = child.kind === "sub" && child.value.query.from.source.objectType;
            if (!type || sites.get(type) !== 1) continue;
            const link = childGrant(root, child, type);
            if (link && sites.get(link.parent) === 1 && primaryKeys.get(link.parent) === link.parentField)
                result.set(type, { parent: link.parent, field: link.childField });
        }
    }
    return result;
}

/** Express a child grant as a semijoin. A keyed read can start at the
 * child. For an ordered page the ordinary relationship planner can probe
 * either side, pushing authorized keys into the scan or testing one
 * ordered page at a time before counting matches. A child reached through an
 * unwindowed collection has a grant exactly when some qualifying parent
 * witnesses it. Keep every original predicate. Windows, singletons and
 * grants choosing fields in the parent scope stay in their original order. */
function liftChildGrants(items: readonly QuerySelection[], objectType: string): QuerySelection[] {
    return items.flatMap((root): QuerySelection[] => {
        if (root.kind !== "sub" || root.value.cardinality !== "many") return [root];
        const parent = root.value.query;
        const lifted: QuerySelection[] = [];
        const remaining = parent.select.filter((item) => {
            if (item.kind !== "sub") return true;
            const link = childGrant(root, item, objectType);
            if (!link) return true;
            const child = item.value.query;
            const where = exists({
                from: parent.from,
                where: parent.where ? and(parent.where, link.condition) : link.condition,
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
                // A direct child granting only its own fields cannot change
                // the parent's membership or mask. The child has a separate
                // grant path. Preserve any branch that selects ancestor fields.
                const local = query.select.filter((column) => {
                    const target = column.kind === "sub" && column.value.query.from.source.objectType;
                    return !target || !childGrant(item, column, target);
                });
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
                                select: local.length ? local : query.select,
                                where: restricted
                                    ? query.where
                                        ? IRExpression.and({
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
    const keys = primaryKey ? fieldValues(scan.where, [primaryKey]) : undefined;
    const point = keys && keys.length > 0 && keys.length <= grantKeyLimit;
    const page = singleDocument && (scan.limit !== undefined || scan.after !== undefined);
    const plans = paths(point || page ? liftChildGrants(document.select, objectType) : document.select).map(
        (select) => ({
            ...document,
            select,
        })
    );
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
        scan.orderBy?.some((order) => order.field.path.length !== 1) ||
        (limit === undefined && !after) ||
        (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) ||
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        !Number.isSafeInteger(offset + (limit ?? 0)) ||
        (scan.where && !restriction(scan.where).exact)
    )
        return plans;
    const source = IRExpression.localReference({ name: query.from.binding });
    const orderBy = scan.orderBy?.map(({ field, direction, nulls }) => ({
        expression: IRExpression.getAt({ source, path: [...field.path] }),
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
    const occurrences = new Map<string, number>();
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
        // A lookup's target is determined by expression typing. Conservatively
        // include every local type until dependency analysis tracks those types.
        if ("kind" in value && value.kind === "lookup") for (const type of known) dependencies.add(type);
        if ("objectType" in value && Predicate.isString(value.objectType) && known.has(value.objectType)) {
            occurrences.set(value.objectType, (occurrences.get(value.objectType) ?? 0) + 1);
            dependencies.add(value.objectType);
        }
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

    const plans = ir.policy
        ? authorizationPlans(resolveQuerySources(ir, ir.policy.objects), objectType, {})
        : [];
    for (const plan of plans) {
        occurrences.clear();
        visit(plan);
        if (occurrences.get(objectType) !== 1) perKey = false;
    }
    // A change to a parent key can affect only its current children and
    // directly edited rows when this is the sole grant and sole parent read.
    // A second parent reference (e.g. EXISTS), even to the same type, can
    // transfer access to an unrelated row. Its scope must remain unrestricted.
    const root = plans.length === 1 && plans[0]!.select.length === 1 ? plans[0]!.select[0] : undefined;
    const item =
        root?.kind === "sub" && root.value.query.select.length === 1 ? root.value.query.select[0] : undefined;
    const link = perKey && dependencies.size === 2 && root && item && childGrant(root, item, objectType);
    const via =
        link &&
        occurrences.get(link.parent) === 1 &&
        ir.objectTypes.find((t) => t.name === link.parent)?.primaryKey === link.parentField
            ? { parent: link.parent, primaryKey: link.parentField, field: link.childField }
            : undefined;
    return { types: [...dependencies], perKey, via };
}
