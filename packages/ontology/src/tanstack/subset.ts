import * as q from "@party-stack/ontology-spec/query/ir";
import { IR } from "@tanstack/db";
import type { Expression, Subset, QueryOrder, OntologyIR } from "@party-stack/ontology-spec";
import type { ObjectSubset } from "@party-stack/ontology-spec/query/ir";
import type { Field, Query } from "@party-stack/ontology-storage";
const field = (...path: string[]): Expression => q.field("row", ...path);
const isField = (value: Expression) => value.kind === "getAt";
import type { LoadSubsetOptions } from "@tanstack/db";

type Definition = OntologyIR["types"][number]["type"];
type Family = "string" | "number" | "boolean" | "date" | "timestamp";
interface Value {
    operand: Expression;
    family?: Family;
    elementFamily?: Family;
    optional: boolean;
}
type Condition = Expression | boolean;
interface Truth {
    yes: Condition;
    no: Condition;
    exact: boolean;
}
const unknown: Truth = { yes: true, no: true, exact: false };
const combine = (op: "and" | "or", values: readonly Condition[]): Condition => {
    const terminal = op === "or";
    if (values.includes(terminal)) return terminal;
    const predicates = values.filter((value): value is Expression => typeof value !== "boolean");
    return predicates.length === 0
        ? !terminal
        : predicates.length === 1
          ? predicates[0]!
          : q[op](...predicates);
};
const predicate = (value: Condition): Expression | undefined =>
    value === true ? undefined : value === false ? q.or() : value;
const negate = (value: Condition): Condition => (typeof value === "boolean" ? !value : q.not(value));

/** Translate TanStack semantics into the shared ontology expression IR. Unsupported expressions
 * widen demand; TanStack still evaluates the original query on the returned rows.
 * In particular, a residual filter or locale comparator must run before LIMIT.
 */
export function analyzeOntologySubset(subset: LoadSubsetOptions, ir?: OntologyIR, objectType?: string) {
    const objects = new Map(ir?.objectTypes.map((type) => [type.name, type]));
    const named = new Map(ir?.types.map((type) => [type.name, type.type]));
    const resolve = (
        type: Definition | undefined,
        path: readonly string[],
        optional = false,
        seen = new Set<Definition>()
    ): Omit<Value, "operand"> | undefined => {
        if (!type || seen.has(type)) return undefined;
        const next = new Set([...seen, type]);
        if (type.kind === "optional") return resolve(type.value.type, path, true, next);
        if (type.kind === "ref") return resolve(named.get(type.value.name), path, optional, next);
        if (type.kind === "objectReference") {
            const object = objects.get(type.value.objectType);
            return resolve(
                object?.properties.find((prop) => prop.name === object.primaryKey)?.type,
                path,
                optional,
                next
            );
        }
        if (path.length)
            return type.kind === "struct"
                ? resolve(
                      type.value.fields.find((prop) => prop.name === path[0])?.type,
                      path.slice(1),
                      optional,
                      next
                  )
                : undefined;
        if (type.kind === "list")
            return { elementFamily: resolve(type.value.elementType, [], false, next)?.family, optional };
        switch (type.kind) {
            case "string":
            case "boolean":
            case "date":
            case "timestamp":
                return { family: type.kind, optional };
            case "integer":
            case "float":
            case "double":
                return { family: "number", optional };
            default:
                return undefined;
        }
    };
    // Whether a property path names a declared value of any type.
    const declared = (
        type: Definition | undefined,
        path: readonly string[],
        seen = new Set<Definition>()
    ): boolean => {
        if (!type || seen.has(type)) return false;
        const next = new Set([...seen, type]);
        if (type.kind === "optional") return declared(type.value.type, path, next);
        if (type.kind === "ref") return declared(named.get(type.value.name), path, next);
        if (!path.length) return true;
        return (
            type.kind === "struct" &&
            declared(type.value.fields.find((prop) => prop.name === path[0])?.type, path.slice(1), next)
        );
    };
    const declaredField = (expression: IR.BasicExpression): Expression | undefined => {
        if (expression.type !== "ref") return undefined;
        const path = IR.getPropRefPropertyPath(expression);
        const type = objects.get(objectType ?? "")?.properties.find((prop) => prop.name === path[0])?.type;
        return path.length && declared(type, path.slice(1)) ? field(...path) : undefined;
    };
    const value = (expression: IR.BasicExpression): Value | undefined => {
        if (expression.type === "ref") {
            const path = IR.getPropRefPropertyPath(expression);
            if (!path.length) return undefined;
            const type = objects
                .get(objectType ?? "")
                ?.properties.find((prop) => prop.name === path[0])?.type;
            const resolved = resolve(type, path.slice(1));
            return resolved && { operand: field(...path), ...resolved };
        }
        // TanStack's length counts a list's elements or a string's UTF-16 units, and gives
        // any other value, including a missing one, length 0. Spec `length` agrees.
        if (expression.type === "func" && expression.name === "length" && expression.args.length === 1) {
            const counted = value(expression.args[0]!);
            return counted &&
                isField(counted.operand) &&
                (counted.family === "string" || "elementFamily" in counted)
                ? { operand: q.length(counted.operand), family: "number", optional: false }
                : undefined;
        }
        if (expression.type !== "val") return undefined;
        const literal: unknown = expression.value;
        if (literal == null) return { operand: q.literal(literal), optional: true };
        if (typeof literal === "string" || typeof literal === "boolean")
            return {
                operand: q.literal(literal),
                family: typeof literal as "string" | "boolean",
                optional: false,
            };
        if (typeof literal === "number" && Number.isFinite(literal))
            return { operand: q.literal(literal), family: "number", optional: false };
        if (typeof literal === "object") {
            const tag = Reflect.get(literal, Symbol.toStringTag) as unknown;
            if (tag === "Temporal.Instant" || tag === "Temporal.PlainDate")
                return {
                    operand: q.literal(literal),
                    family: tag === "Temporal.Instant" ? "timestamp" : "date",
                    optional: false,
                };
        }
        return undefined;
    };
    const present = (v: Value): Condition =>
        !v.optional
            ? true
            : isField(v.operand)
              ? // Ontology object decoding normalizes optional nulls to undefined.
                q.ne(v.operand, q.literal(undefined))
              : false;
    const truth = (expression: IR.BasicExpression): Truth => {
        if (expression.type === "val" && (typeof expression.value === "boolean" || expression.value == null))
            return {
                yes: expression.value === true,
                no: expression.value === false,
                exact: true,
            };
        if (expression.type === "ref") {
            const v = value(expression);
            return v?.family === "boolean"
                ? {
                      yes: q.eq(v.operand, q.literal(true)),
                      no: q.eq(v.operand, q.literal(false)),
                      exact: true,
                  }
                : unknown;
        }
        if (expression.type !== "func") return unknown;
        const { name, args } = expression;
        // Outside a matching ordered window a seek is still a predicate.
        if (name === "after" && args[0]) return truth(args[0]);
        if (name === "and" || name === "or") {
            const children = args.map(truth);
            return {
                yes: combine(
                    name,
                    children.map((c) => c.yes)
                ),
                no: combine(
                    name === "and" ? "or" : "and",
                    children.map((c) => c.no)
                ),
                exact: children.every((c) => c.exact),
            };
        }
        if (name === "not" && args.length === 1) {
            const child = truth(args[0]!);
            return { yes: child.no, no: child.yes, exact: child.exact };
        }
        if ((name === "isNull" || name === "isUndefined") && args.length === 1) {
            // A presence check needs only a declared field, so it also covers lists and
            // structs, which have no scalar comparison.
            const operand = args[0] && (value(args[0])?.operand ?? declaredField(args[0]));
            if (!operand) return unknown;
            const yes = q.eq(operand, q.literal(name === "isNull" ? null : undefined));
            return { yes, no: negate(yes), exact: true };
        }
        const left = args[0] && value(args[0]);
        if (!left) return unknown;
        // Physical PlainDate equality follows ISO day ordering, while TanStack
        // equality also distinguishes calendars. Neither an equality/membership
        // predicate nor its negation is exact at that boundary. Broaden both
        // branches and let TanStack filter before applying its window.
        if (left.family === "date" && (name === "eq" || name === "in")) return unknown;
        if (name === "in" && args[1]?.type === "ref") {
            const array = value(args[1]);
            if (!array?.elementFamily || !isField(array.operand)) return unknown;
            if (!left.family) return { yes: false, no: false, exact: true };
            if (left.family !== array.elementFamily) return unknown;
            const yes = q.contains(array.operand, left.operand);
            return {
                yes: combine("and", [present(left), yes]),
                no: combine("and", [present(left), negate(yes)]),
                exact: true,
            };
        }
        if (name === "in" && args[1]?.type === "val" && Array.isArray(args[1].value)) {
            const items = (args[1].value as unknown[])
                .filter((item) => item != null)
                .map((item) => value(new IR.Value(item)));
            if (items.some((item) => !item || item.family !== left.family)) return unknown;
            const yes = q.inArray(
                left.operand,
                q.literal(
                    items.map(
                        (item) => (item!.operand as Extract<Expression, { kind: "literal" }>).value.value
                    )
                )
            );
            return {
                yes: combine("and", [present(left), yes]),
                no: combine("and", [present(left), negate(yes)]),
                exact: true,
            };
        }
        if (!["eq", "gt", "gte", "lt", "lte", "like", "ilike"].includes(name)) return unknown;
        const right = args[1] && value(args[1]);
        if (!right || args.length !== 2) return unknown;
        if (!left.family || !right.family) return { yes: false, no: false, exact: true };
        if (left.family !== right.family) return unknown;
        const guard = combine("and", [present(left), present(right)]);
        let yes: Expression;
        if (name === "eq" || name === "gt" || name === "gte" || name === "lt" || name === "lte")
            yes = q[name](left.operand, right.operand);
        else if ((name === "like" || name === "ilike") && left.family === "string")
            yes = q[name](left.operand, right.operand);
        else return unknown;
        // Equality against a defined operand already rejects missing values. Two
        // optional operands can both be missing and still compare equal in storage.
        // Negation always needs the guard: TanStack treats missing as UNKNOWN,
        // whereas storage's NOT turns an ordinary false comparison into true.
        return {
            yes: name === "eq" && (!left.optional || !right.optional) ? yes : combine("and", [guard, yes]),
            no: combine("and", [guard, negate(yes)]),
            exact: true,
        };
    };
    // Load the entire leading-value tie on cursor requests. A local lastKey
    // does not prove remote coverage for a composite ordering boundary.
    const cursor = subset.cursor
        ? truth(new IR.Func("or", [subset.cursor.whereFrom, subset.cursor.whereCurrent]))
        : undefined;
    const orderBy: QueryOrder[] = [];
    let ordered = true;
    let homogeneousOrder = true;
    for (const order of subset.orderBy ?? []) {
        const v = value(order.expression);
        const compare = order.compareOptions;
        homogeneousOrder &&= !!v?.family && (compare.nulls === "first" || compare.nulls === "last");
        if (
            order.expression.type !== "ref" ||
            !v ||
            compare.stringSort === "custom" ||
            (v.family === "string" && compare.stringSort !== "lexical")
        ) {
            ordered = false;
            break;
        }
        orderBy.push({
            expression: v.operand,
            direction: compare.direction,
            nulls: compare.nulls,
        });
    }
    // The primary key ends every order, ascending, as TanStack breaks ties by key in its
    // results and in an exact window's comparator. An app need not state it.
    const primaryKey = objects.get(objectType ?? "")?.primaryKey;
    const keyType = objects.get(objectType ?? "")?.properties.find((prop) => prop.name === primaryKey)?.type;
    const keyValue = primaryKey ? resolve(keyType, []) : undefined;
    const keyed = (subset.orderBy ?? []).some(
        (order) =>
            order.expression.type === "ref" &&
            IR.getPropRefPropertyPath(order.expression).length === 1 &&
            IR.getPropRefPropertyPath(order.expression)[0] === primaryKey
    );
    if (ordered && orderBy.length && primaryKey && keyValue && !keyed)
        orderBy.push({ expression: field(primaryKey), direction: "asc", nulls: "first" });
    const conjuncts = (expr: IR.BasicExpression): IR.BasicExpression[] =>
        expr.type === "func" && expr.name === "and" ? expr.args.flatMap(conjuncts) : [expr];
    const terms = subset.where ? conjuncts(subset.where) : [];
    // `.after()` cannot see the object type, so a seek is checked here. Without the primary key, a
    // cursor names every row that shares its values, and skips the ones not shown yet. A value of
    // another type than its property is past no row.
    for (const term of terms) {
        if (term.type !== "func" || term.name !== "after" || !primaryKey) continue;
        let unique = false;
        for (let i = 1; i < term.args.length; i += 3) {
            const [ref, literal] = term.args.slice(i, i + 2);
            if (ref?.type !== "ref" || literal?.type !== "val") continue;
            const path = IR.getPropRefPropertyPath(ref);
            if (path.length === 1 && path[0] === primaryKey) {
                if (literal.value == null)
                    throw new TypeError(`after requires a value for ${objectType}.${primaryKey}.`);
                unique = true;
            }
            const family = value(ref)?.family;
            if (literal.value == null || !family || value(literal)?.family === family) continue;
            const name = `${objectType}.${path.join(".")}`;
            throw new TypeError(
                family === "date" || family === "timestamp"
                    ? `after cannot seek by ${name}, a ${family}. Grow the limit instead, or order by a string or number.`
                    : `after requires a ${family} for ${name}.`
            );
        }
        if (!unique)
            throw new RangeError(
                `To avoid skipping ties, end the order with ${objectType}.${primaryKey} and pass its value from the last displayed row to after().`
            );
    }
    // Lift a top-level seek only when its full tuple matches the requested
    // order, including missing-value placement and the final primary key.
    const seek = terms.find((term) => term.type === "func" && term.name === "after");
    const boundary = () => {
        if (
            seek?.type !== "func" ||
            !ordered ||
            !homogeneousOrder ||
            !keyed ||
            cursor ||
            seek.args.length !== 1 + 3 * orderBy.length
        )
            return;
        const last = subset.orderBy?.at(-1)?.expression;
        if (last?.type !== "ref") return;
        const lastPath = IR.getPropRefPropertyPath(last);
        if (lastPath.length !== 1 || lastPath[0] !== primaryKey) return;
        const values: (string | number | boolean | undefined)[] = [];
        for (const [i, order] of orderBy.entries()) {
            const [ref, literal, comparison] = seek.args.slice(1 + 3 * i, 4 + 3 * i);
            if (
                ref?.type !== "ref" ||
                literal?.type !== "val" ||
                comparison?.type !== "val" ||
                comparison.value !== order.direction + ":" + order.nulls ||
                order.expression.kind !== "getAt"
            )
                return;
            const path = IR.getPropRefPropertyPath(ref);
            const expected = order.expression.value.path;
            if (path.length !== expected.length || !path.every((part, j) => part === expected[j])) return;
            const item: unknown = literal.value;
            if (
                item != null &&
                (value(literal)?.family !== value(ref)?.family ||
                    (typeof item !== "number" && typeof item !== "string" && typeof item !== "boolean"))
            )
                return;
            values.push(item ?? undefined);
        }
        const key = values.at(-1);
        if (typeof key === "string" || typeof key === "number") return { values, key };
    };
    const after = boundary();
    const filters = terms.filter((term) => !after || term !== seek).map(truth);
    const filter = {
        yes: combine(
            "and",
            filters.map((term) => term.yes)
        ),
        exact: filters.every((term) => term.exact),
    };
    const bounded = filter.exact && ordered && !cursor;
    const limit = bounded && subset.limit !== undefined ? subset.limit + (subset.offset ?? 0) : undefined;
    // A finite prefix is independently complete only when the full comparison
    // has known domains and ends in the unique key. This is schema evidence, never
    // an inference from whichever rows happen to be cached.
    const orderedWindowExact =
        bounded &&
        homogeneousOrder &&
        subset.limit !== undefined &&
        Number.isSafeInteger(subset.limit) &&
        subset.limit >= 0 &&
        limit !== undefined &&
        Number.isSafeInteger(limit) &&
        limit >= 0 &&
        Number.isSafeInteger(subset.offset ?? 0) &&
        (subset.offset ?? 0) >= 0 &&
        !!keyValue &&
        !keyValue.optional &&
        (keyValue.family === "string" || keyValue.family === "number");
    const subsetIR = {
        where: predicate(combine("and", [filter.yes, cursor?.yes ?? true])),
        ...(ordered && orderBy.length ? { orderBy } : {}),
        ...(after || (limit !== undefined && Number.isSafeInteger(limit))
            ? {
                  page: {
                      ...(after ? { after } : {}),
                      ...(limit !== undefined && Number.isSafeInteger(limit) ? { limit } : {}),
                  },
              }
            : {}),
    } satisfies Subset;
    return {
        subset: subsetIR,
        exact: filter.exact && ordered && !cursor,
        filterExact: filter.exact,
        orderExact: ordered,
        orderedWindowExact,
    };
}

/** Raw Tables/transaction adapter. The analyzer's filter is already a storage filter over
 * the `row` binding; only field ordering and the window change shape. */
function storageScan(subset: ReturnType<typeof analyzeOntologySubset>["subset"]): Query {
    const path = (e: Expression): Field => ({
        _tag: "Field",
        path: (e as Extract<Expression, { kind: "getAt" }>).value.path,
    });
    return {
        where: subset.where,
        ...(subset.orderBy
            ? {
                  orderBy: subset.orderBy.map((o) => ({
                      field: path(o.expression),
                      direction: o.direction,
                      nulls: o.nulls,
                  })),
              }
            : {}),
        ...(subset.page?.after ? { after: subset.page.after } : {}),
        ...(subset.page?.limit !== undefined ? { limit: subset.page.limit } : {}),
    };
}
export function analyzeStorageSubset(subset: LoadSubsetOptions, ir?: OntologyIR, objectType?: string) {
    const analysis = analyzeOntologySubset(subset, ir, objectType);
    return { ...analysis, query: storageScan(analysis.subset) };
}
export function storageSubset(subset: LoadSubsetOptions, ir?: OntologyIR, objectType?: string): Query {
    return analyzeStorageSubset(subset, ir, objectType).query;
}
export function ontologySubset(subset: LoadSubsetOptions, ir: OntologyIR, objectType: string): ObjectSubset {
    return {
        from: { source: { objectType }, binding: "row" },
        ...analyzeOntologySubset(subset, ir, objectType).subset,
    };
}
