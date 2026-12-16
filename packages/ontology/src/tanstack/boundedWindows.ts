import { BackendError } from "@party-stack/ontology-backend";
import { fieldValues } from "@party-stack/ontology-storage";
import { IR } from "@tanstack/db";
import { analyzeOntologySubset, analyzeStorageSubset } from "./subset.js";
import type { OntologyIR } from "@party-stack/ontology-spec";
import type { Filter } from "@party-stack/ontology-storage";
import type { LoadSubsetOptions } from "@tanstack/db";

/**
 * Which reads a live collection fails instead of loading every row their filter matches.
 *
 * - `false`: none. A limit the source cannot be given is applied locally, after a full read.
 * - `true`: reads of a query with a limit. TanStack DB removes the limit itself, before the
 *   collection sees the read, from a query with `fn.where`, a computed or custom sort, an inner
 *   join, grouping or `distinct`. Those reads look unlimited, so this does not catch them.
 * - `"all-reads"`: also every read without a limit, unless its filter names primary keys. For a
 *   type too large to ever load in full.
 */
export type BoundedWindowPolicy = boolean | "all-reads";
/** One policy for every object type, or a policy by object type name. */
export type BoundedWindowPolicies = BoundedWindowPolicy | Readonly<Record<string, BoundedWindowPolicy>>;

/** The policy for one object type. A type the record leaves out uses `fallback`. */
export const boundedWindowPolicy = (
    policies: BoundedWindowPolicies | undefined,
    objectType: string,
    fallback: BoundedWindowPolicy = false
): BoundedWindowPolicy =>
    typeof policies !== "object"
        ? (policies ?? fallback)
        : Object.hasOwn(policies, objectType)
          ? policies[objectType]!
          : fallback;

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
    /** Fail it before anything is read. */
    | { readonly kind: "refuse"; readonly error: BackendError }
    /** Load up to one row more than `rows`, and fail it if there are that many. */
    | { readonly kind: "at-most"; readonly rows: number; readonly error: BackendError };

/**
 * Plans reads under a policy, before they become demand. The plan depends on the query alone,
 * never on what is cached, so a list does not work or fail by what else is on screen.
 *
 * TanStack DB follows a limited query's reads with ones that carry no limit: rows that tie with
 * the window's last one, for a query with a join, and every matching row after a read fails or a
 * shown row moves while the first one loads. They come from the same subscription, so its limit
 * is remembered, and holds for them too.
 */
export function makeBoundedReads(options: {
    readonly ir: OntologyIR;
    readonly objectType: string;
    readonly policy: BoundedWindowPolicy;
}): (requested: LoadSubsetOptions) => BoundedRead {
    const { ir, objectType, policy } = options;
    const primaryKey = ir.objectTypes.find((type) => type.name === objectType)?.primaryKey;
    const windows = new WeakMap<object, { readonly rows: number; readonly request: LoadSubsetOptions }>();
    const refusal = (message: string, retryable = false) =>
        new BackendError({
            operation: "ontology.collection",
            kind: retryable ? "Unavailable" : "NotImplemented",
            retryable,
            message: `requireBoundedWindows does not allow ${message}`,
        });
    return (requested) => {
        if (!policy) return { kind: "load" };
        const { limit, subscription } = requested;
        if (limit === 0) return { kind: "nothing" };
        const previous = subscription && windows.get(subscription);
        const window = limit === undefined ? previous : undefined;
        const rows = limit === undefined ? (window?.rows ?? Infinity) : limit + (requested.offset ?? 0);
        if (limit !== undefined && subscription)
            windows.set(subscription, {
                // A later page asks for fewer rows than the whole window.
                rows: previous && previous.rows !== Infinity ? Math.max(previous.rows, rows) : rows,
                request: requested,
            });
        if (rows === Infinity && policy !== "all-reads") return { kind: "load" };
        const analysis = analyzeStorageSubset(requested, ir, objectType);
        if (limit !== undefined && analysis.orderedWindowExact) return { kind: "load" };
        const named = primaryKey ? namedRows(analysis.query.where, primaryKey) : Infinity;
        if (named !== Infinity && named <= rows) return { kind: "load" };
        if (rows === Infinity)
            return {
                kind: "refuse",
                error: refusal(
                    `a read of every matching ${objectType} row. Add a limit with a stored sort and filter, or filter by primary key.`
                ),
            };
        if (window) {
            const tied = requested.where !== window.request.where;
            const sort = window.request.orderBy?.[0]?.expression;
            return {
                kind: "at-most",
                rows,
                error: tied
                    ? refusal(
                          `a limited list of ${objectType} to load more rows than its limit, and more than ${rows} may tie with its last row on "${sort && compared(sort)}". Sort first by a property whose values differ.`
                      )
                    : refusal(
                          `a limited list of ${objectType} to fall back to every matching row, after a read failed or a row moved while it loaded. Open the list again.`,
                          true
                      ),
            };
        }
        return {
            kind: "refuse",
            error: refusal(
                `a limited list of ${objectType} to load every matching row. ${obstacle(requested, ir, objectType)}`
            ),
        };
    };
}
