import { readBudget, readLimitExceeded } from "@party-stack/ontology-backend";
import { fieldValues } from "@party-stack/ontology-storage";
import { IR } from "@tanstack/db";
import { analyzeOntologySubset, analyzeStorageSubset } from "./subset.js";
import type { BackendError, ReadLimits } from "@party-stack/ontology-backend";
import type { OntologyIR } from "@party-stack/ontology-spec";
import type { Filter } from "@party-stack/ontology-storage";
import type { LoadSubsetOptions } from "@tanstack/db";

/** The most rows a filter can match because it names their primary keys, or Infinity. */
const namedRows = (filter: Filter | undefined, primaryKey: string): number => {
    const keys = fieldValues(filter, [primaryKey]);
    if (keys) return new Set(keys).size;
    if (filter?.kind !== "and") return Infinity;
    return Math.min(
        Infinity,
        ...filter.value.expressions.map((condition) => namedRows(condition as Filter, primaryKey))
    );
};

/** Functions the analyzer reads as a comparison; any other one computes a value. */
const comparisons: ReadonlySet<string> = new Set([
    "and",
    "or",
    "not",
    "eq",
    "gt",
    "gte",
    "lt",
    "lte",
    "in",
    "like",
    "ilike",
    "isNull",
    "isUndefined",
    "length",
]);
const computed = (expression: IR.BasicExpression): string | undefined => {
    if (expression.type !== "func") return undefined;
    if (!comparisons.has(expression.name)) return expression.name;
    for (const argument of expression.args) {
        const name = computed(argument);
        if (name) return name;
    }
    return undefined;
};
const compared = (expression: IR.BasicExpression): string | undefined => {
    if (expression.type === "ref") return IR.getPropRefPropertyPath(expression).join(".");
    if (expression.type !== "func") return undefined;
    for (const argument of expression.args) {
        const name = compared(argument);
        if (name) return name;
    }
    return undefined;
};

/** Why a limit cannot be passed on, and what to change. Names properties, never values. */
function obstacle(requested: LoadSubsetOptions, ir: OntologyIR, objectType: string): string {
    const analyze = (subset: LoadSubsetOptions) => analyzeOntologySubset(subset, ir, objectType);
    for (const term of requested.orderBy ?? []) {
        if (analyze({ orderBy: [term] }).orderExact) continue;
        if (term.expression.type !== "ref")
            return "It sorts by a computed value. Sort by a stored property instead.";
        const name = `"${compared(term.expression)}"`;
        const lexical = {
            ...term,
            compareOptions: {
                direction: term.compareOptions.direction,
                nulls: term.compareOptions.nulls,
                stringSort: "lexical" as const,
            },
        };
        return analyze({ orderBy: [lexical] }).orderExact
            ? `It sorts ${name} by locale or with a custom comparator. Sort it with stringSort: "lexical" instead.`
            : `It sorts by ${name}, which is not a stored string, number, boolean, date or timestamp.`;
    }
    const conditions = (where: IR.BasicExpression): readonly IR.BasicExpression[] =>
        where.type === "func" && where.name === "and" ? where.args.flatMap(conditions) : [where];
    for (const where of requested.where ? conditions(requested.where) : []) {
        if (analyze({ where: where as IR.BasicExpression<boolean> }).filterExact) continue;
        const name = computed(where);
        return name
            ? `Its filter computes a value with ${name}(). Filter by a stored value instead.`
            : `Its filter on "${compared(where)}" cannot be sent exactly. Compare a stored property with a value of its own type.`;
    }
    return requested.cursor
        ? "It loads more rows after its first ones, which a list with a join cannot do by limit. Open it with a larger limit, or query the joined rows apart."
        : "Its order, limit or primary key cannot be compared exactly.";
}

/** What to do with one of the collection's reads. */
export type BoundedRead =
    /** Load it as it is. */
    | { readonly kind: "load" }
    /** It asks for no rows. */
    | { readonly kind: "nothing" }
    /** Load at most one row more than `rows`, and fail with `error` if there are that many, then
     * or later. */
    | { readonly kind: "at-most"; readonly rows: number; readonly error: () => BackendError };

/**
 * Plans a collection's reads under its read limits, before they become demand. The plan depends
 * on the query alone, never on what is cached, so a list does not work or fail by what else is
 * on screen.
 *
 * A read the source can answer exactly loads as it is: a window it filters and sorts itself, or
 * primary keys that fit the budget. Any other read is an `at-most` read of its budget: its
 * filter's rows, as far as the source can send that filter, which TanStack DB then filters, sorts
 * and limits locally. With a budget of Infinity, it loads as it is.
 *
 * The budget counts the query's own `offset + limit`, not the spare rows the replica adds to a
 * window. TanStack DB follows a limited query's reads with ones that carry no limit: rows that tie
 * with the window's last one, for a query with a join, and every matching row after a read fails or
 * a shown row moves while the first one loads. They come from the same subscription, so its
 * limit is remembered, and holds for them too.
 */
export function makeBoundedReads(options: {
    readonly ir: OntologyIR;
    readonly objectType: string;
    readonly limits: ReadLimits;
}): (requested: LoadSubsetOptions) => BoundedRead {
    const { ir, objectType, limits } = options;
    const primaryKey = ir.objectTypes.find((type) => type.name === objectType)?.primaryKey;
    const windows = new WeakMap<object, { readonly rows: number; readonly request: LoadSubsetOptions }>();
    const exceeded = (budget: number, reason: string, retryable?: boolean) =>
        readLimitExceeded({
            operation: "ontology.collection",
            subject: `Loading ${objectType}`,
            budget,
            limits,
            reason,
            retryable,
        });
    return (requested) => {
        const { limit, subscription } = requested;
        if (limit === 0) return { kind: "nothing" };
        const previous = subscription && windows.get(subscription);
        const window = limit === undefined ? previous : undefined;
        const rows = limit === undefined ? (window?.rows ?? Infinity) : limit + (requested.offset ?? 0);
        if (limit !== undefined && subscription)
            // A later page asks for fewer rows than the whole window.
            windows.set(subscription, { rows: Math.max(previous?.rows ?? 0, rows), request: requested });
        const analysis = analyzeStorageSubset(requested, ir, objectType);
        if (limit !== undefined && analysis.orderedWindowExact) return { kind: "load" };
        const named = primaryKey ? namedRows(analysis.query.where, primaryKey) : Infinity;
        const budget = readBudget(limits, rows !== Infinity ? rows : named);
        if (budget === Infinity || named <= budget) return { kind: "load" };
        if (rows === Infinity)
            return {
                kind: "at-most",
                rows: budget,
                error: () =>
                    exceeded(
                        budget,
                        `A list of ${objectType} without a limit reads every row its filter matches. Add a limit with a stored sort and filter, filter by primary key, narrow its filter, or raise maxUnboundedRows.`
                    ),
            };
        if (window) {
            const sort = window.request.orderBy?.[0]?.expression;
            return {
                kind: "at-most",
                rows: budget,
                error: () =>
                    requested.where !== window.request.where
                        ? exceeded(
                              budget,
                              `A limited list of ${objectType} also loads the rows that tie with its last row on "${sort && compared(sort)}". Sort first by a property whose values differ.`
                          )
                        : exceeded(
                              budget,
                              `A limited list of ${objectType} falls back to every matching row after a read failed or a row moved while it loaded. Open the list again.`,
                              true
                          ),
            };
        }
        return {
            kind: "at-most",
            rows: budget,
            error: () =>
                exceeded(
                    budget,
                    `A limited list of ${objectType} reads every row its filter matches to apply its limit itself. ${obstacle(requested, ir, objectType)} Or narrow its filter.`
                ),
        };
    };
}
