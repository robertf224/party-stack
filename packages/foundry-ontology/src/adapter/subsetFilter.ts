import { resolveType } from "@party-stack/ontology-spec/utils";
import { likePrefix } from "@party-stack/ontology-storage";
import {
    filterOperand,
    inValues,
    lengthComparison,
    lengthEmptiness,
} from "@party-stack/ontology-storage/tables";
import { on, target, type StructFields, type Target } from "./structFields.js";
import type { PropertyIdentifier, SearchJsonQueryV2 } from "@osdk/foundry.ontologies";
import type { SourceQueryPlan } from "@party-stack/ontology-backend";
import type { ObjectTypeDef, OntologyIR, TypeDef } from "@party-stack/ontology-spec";
import type { Field, Filter, FilterOperand, Scalar } from "@party-stack/ontology-storage";

/** A Foundry filter, and whether it returns exactly the matching rows rather than a superset. */
interface Translation {
    readonly query: SearchJsonQueryV2;
    readonly exact: boolean;
}
/** A term every decoded row satisfies: answered exactly, with nothing to send. */
const always = Symbol("always");
type Translated = Translation | typeof always | undefined;

/** Array properties by name, `true` when the property is required. Foundry's `isNull` is
 * true for an empty array as well as a missing one, so arrays need their own rules. */
export type ArrayProperties = ReadonlyMap<string, boolean>;

/** Properties and struct fields whose decoded value is never `null`, by path joined with `.`:
 * the primary key, every optional property, whose missing value decoding leaves `undefined`,
 * and every optional field of an optional struct, which reads as `undefined` when either is
 * missing. A comparison's guard against `null` is then true of every row. */
export function nullFreeProperties(ir: OntologyIR, definition: ObjectTypeDef): ReadonlySet<string> {
    const paths = new Set<string>();
    for (const property of definition.properties) {
        const resolved = resolveType(ir, property.type);
        if (property.name === definition.primaryKey || resolved.kind === "optional") paths.add(property.name);
        if (resolved.kind !== "optional") continue;
        const struct = resolveType(ir, resolved.value.type);
        if (struct.kind !== "struct") continue;
        for (const field of struct.value.fields)
            if (resolveType(ir, field.type).kind === "optional") paths.add(`${property.name}.${field.name}`);
    }
    return paths;
}

export function arrayProperties(ir: OntologyIR, definition: ObjectTypeDef): ArrayProperties {
    const list = (type: TypeDef, required = true): boolean | undefined => {
        const resolved = resolveType(ir, type);
        if (resolved.kind === "optional") return list(resolved.value.type, false);
        return resolved.kind === "list" ? required : undefined;
    };
    const arrays = new Map<string, boolean>();
    for (const property of definition.properties) {
        const required = list(property.type);
        if (required !== undefined) arrays.set(property.name, required);
    }
    return arrays;
}

const scalar = (value: Scalar): unknown =>
    value instanceof Date
        ? value.toISOString()
        : typeof value === "object" && value !== null && "toString" in value
          ? value.toString()
          : value;

const property = (field: Field): string | undefined => (field.path.length === 1 ? field.path[0] : undefined);
const isNull = (subject: { field: string } | { propertyIdentifier: PropertyIdentifier }, value: boolean) =>
    ({ type: "isNull", ...subject, value }) as SearchJsonQueryV2;
/** A term Foundry compares exactly with `eq`, `in` and ranges. */
const comparable = (term: Target | undefined): term is Target => term?.exact === true;

/** `field == null` with the field on either side. */
const nullCheck = (filter: Filter): Field | undefined => {
    if (filter.kind !== "eq") return;
    const left = filterOperand(filter.value.left);
    const right = filterOperand(filter.value.right);
    const [field, other] = left?.kind === "field" ? [left, right] : [right, left];
    return field?.kind === "field" && other?.kind === "literal" && other.value === null
        ? field.field
        : undefined;
};
/** `field == undefined` with the field on either side. */
const missing = (filter: Filter): Field | undefined => {
    if (filter.kind !== "eq") return;
    const left = filterOperand(filter.value.left);
    const right = filterOperand(filter.value.right);
    const [field, other] = left?.kind === "field" ? [left, right] : [right, left];
    return field?.kind === "field" && other?.kind === "literal" && other.value === undefined
        ? field.field
        : undefined;
};
/** A present scalar literal that Foundry can compare against. */
const sendable = (operand: FilterOperand | undefined): operand is { kind: "literal"; value: Scalar } =>
    operand?.kind === "literal" && operand.value != null && typeof operand.value !== "bigint";

/** Rows whose value starts with `start`, as a string range: from `start` up to `start` with its
 * last character incremented. Undefined when a bound would hold a character at U+D800 or later,
 * which Foundry's ranges compare differently from storage. */
function prefixRange(term: Target, start: string): SearchJsonQueryV2 | undefined {
    if (!start || /[\uD800-\uFFFF]/.test(start) || start.charCodeAt(start.length - 1) >= 0xd7ff) return;
    const end = start.slice(0, -1) + String.fromCharCode(start.charCodeAt(start.length - 1) + 1);
    return {
        type: "and",
        value: [
            { type: "gte", ...on(term), value: start },
            { type: "lt", ...on(term), value: end },
        ],
    } as SearchJsonQueryV2;
}

/** A case-sensitive LIKE prefix (`abc%`) is sent exactly as a string range; a pattern that
 * continues after its literal start is narrowed by that range. Otherwise, Foundry matches
 * `wildcard` against each lowercased token of a string: `*` cannot lead, and a pattern cannot
 * span spaces or punctuation. A pattern that starts with a word is sent as that word's prefix,
 * which one of the value's tokens must start with. The result is a superset, rechecked here;
 * patterns that start with a wildcard or punctuation stay local. For a prefix that ignores the
 * case of its first letter, an app sends `like "Gol%" or like "gol%"`: two exact ranges. */
function likeFilter(
    field: Field,
    pattern: string,
    insensitive: boolean,
    structs: StructFields
): Translation | undefined {
    const term = target(field.path, structs);
    if (!term || (term.kind !== undefined && term.kind !== "string")) return;
    // The pattern's literal start, unescaped (a backslash makes `%` or `_` literal). Without
    // wildcards, LIKE is equality where Foundry compares exactly.
    const start = likePrefix(pattern);
    if (!insensitive && start.rest === "none" && comparable(term))
        return { query: { type: "eq", ...on(term), value: start.prefix }, exact: true };
    // A case-sensitive literal start narrows Foundry's search to the range of strings that
    // start with it, since Foundry's ranges compare like storage below U+D800. A pattern that is
    // just that start and `%` is exact; otherwise the word prefix below narrows it further.
    const word = /^[a-z0-9]+/.exec(start.prefix.toLowerCase())?.[0];
    const wildcard = word
        ? ({ type: "wildcard", propertyIdentifier: term.identifier, value: `${word}*` } as SearchJsonQueryV2)
        : undefined;
    const range =
        !insensitive && start.prefix && comparable(term) ? prefixRange(term, start.prefix) : undefined;
    if (range) {
        if (start.rest === "any") return { query: range, exact: true };
        return {
            query: wildcard ? ({ type: "and", value: [range, wildcard] } as SearchJsonQueryV2) : range,
            exact: false,
        };
    }
    if (!wildcard) return;
    return { query: wildcard, exact: false };
}

/** Filters Foundry can answer, shared by HTTP reads and WebSocket watches. Unsupported
 * terms broaden membership; sort, limit and cursors stay local so watches include future
 * window entrants. Behaviour was checked against Foundry's search API:
 * - `eq`, `in`, `contains` and ranges compare like storage. Strings compare case-sensitively,
 *   and ranges exclude null. A string range compares by code point, so a bound holding a
 *   character at U+D800 or later stays local.
 * - `not` is a plain complement that includes null, as storage's is. It is sent only over an
 *   exact filter, since negating a superset would drop rows.
 * - `isNull` is exact for scalars. On arrays it is also true for an empty array, so it
 *   answers `length(array) == 0` (missing or empty) exactly, and a missing check alone as a
 *   superset. Other array lengths and every string length stay local.
 * - `field != null` on a property that is never `null` once decoded (`nullFree`) is true of
 *   every row: it is not sent, and does not make its filter a superset.
 * - A struct field is sent with Foundry's struct-field identifier, as a property is by name,
 *   when `structs` declares it (`structFields.ts`). Other two-segment paths, into a geopoint,
 *   an attachment or a list, and deeper paths stay local.
 * - Foundry compares a string struct field exactly only when it has the Selectable render
 *   hint: without it `eq` and `in` match no row and ranges compare word tokens, with no
 *   error, and a negation of either is just as wrong. So `eq`, `in` and ranges are sent for a
 *   string struct field only when `structs` marks it exact, and stay local otherwise; a LIKE
 *   without wildcards is sent as `eq` then, and otherwise as its word prefix. Numbers and
 *   timestamps compare exactly without the hint, and missing checks and the LIKE word prefix
 *   work either way.
 */
function translate(
    filter: Filter,
    arrays: ArrayProperties,
    nullFree: ReadonlySet<string>,
    structs: StructFields,
    recurse: (filter: Filter) => Translated
): Translated {
    if (filter.kind === "and" || filter.kind === "or") {
        const children = filter.value.expressions.map(recurse);
        if (filter.kind === "or" && children.some((child) => !child)) return;
        // One branch that every row satisfies makes the whole OR true of every row.
        if (filter.kind === "or" && children.includes(always)) return always;
        const known = children.filter((child) => child !== undefined);
        const sent = known.filter((child): child is Translation => child !== always);
        if (!sent.length) return known.length === children.length && known.length ? always : undefined;
        return {
            query: { type: filter.kind, value: sent.map((child) => child.query) },
            exact: known.length === children.length && sent.every((child) => child.exact),
        };
    }
    if (filter.kind === "not" || filter.kind === "ne") {
        const negated = filter.kind === "not" ? filter.value.expression : { ...filter, kind: "eq" as const };
        const never = nullCheck(negated);
        if (never && nullFree.has(never.path.join("."))) return always;
        const inner = recurse(negated);
        return inner !== always && inner?.exact
            ? { query: { type: "not", value: inner.query }, exact: true }
            : undefined;
    }
    // `length(array)` against a bound that only distinguishes empty from nonempty. Foundry's
    // `isNull` is true for a missing or empty array, which is exactly a length of 0.
    const counted = lengthComparison(filter);
    if (counted) {
        const name = property(counted.field);
        const empty = lengthEmptiness(counted.op, counted.bound);
        // String lengths stay local.
        if (!name || !arrays.has(name) || empty === undefined) return;
        return {
            query: empty
                ? isNull({ field: name }, true)
                : { type: "not", value: isNull({ field: name }, true) },
            exact: true,
        };
    }
    const absent = missing(filter);
    if (absent) {
        const term = target(absent.path, structs);
        if (!term) return;
        return { query: isNull(on(term), true), exact: !arrays.has(term.key) };
    }
    if (!("left" in filter.value)) return;
    const left = filterOperand(filter.value.left);
    const right = filterOperand(filter.value.right);
    if (filter.kind === "like" || filter.kind === "ilike") {
        if (left?.kind !== "field" || right?.kind !== "literal" || typeof right.value !== "string") return;
        return likeFilter(left.field, right.value, filter.kind === "ilike", structs);
    }
    if (filter.kind === "contains") {
        const name = left?.kind === "field" ? property(left.field) : undefined;
        if (!name || !sendable(right)) return;
        return { query: { type: "contains", field: name, value: scalar(right.value) }, exact: true };
    }
    if (filter.kind === "in") {
        const term = left?.kind === "field" ? target(left.field.path, structs) : undefined;
        const values = inValues(filter);
        if (!comparable(term) || values.some((value) => value == null || typeof value === "bigint")) return;
        return {
            query: { type: "in", ...on(term), value: values.map((value) => scalar(value as Scalar)) },
            exact: true,
        };
    }
    if (
        filter.kind !== "eq" &&
        filter.kind !== "lt" &&
        filter.kind !== "lte" &&
        filter.kind !== "gt" &&
        filter.kind !== "gte"
    )
        return;
    const flipped = { eq: "eq", gt: "lt", gte: "lte", lt: "gt", lte: "gte" } as const;
    const [field, value, op] =
        left?.kind === "field" ? [left, right, filter.kind] : [right, left, flipped[filter.kind]];
    const term = field?.kind === "field" ? target(field.field.path, structs) : undefined;
    if (!comparable(term) || arrays.has(term.key) || !sendable(value)) return;
    // Foundry's string ranges compare by code point, storage's by UTF-16 code unit (as Foundry's
    // ordering also does). They disagree only against a character at U+D800 or later, so such a
    // bound is checked locally instead.
    if (op !== "eq" && typeof value.value === "string" && /[\uD800-\uFFFF]/.test(value.value)) return;
    const query = { type: op, ...on(term), value: scalar(value.value) } as SearchJsonQueryV2;
    // Storage orders a missing value before every other value; Foundry's ranges exclude null.
    return {
        query: op === "lt" || op === "lte" ? { type: "or", value: [query, isNull(on(term), true)] } : query,
        exact: true,
    };
}

const queryOf = (translated: Translated): SearchJsonQueryV2 | undefined =>
    translated === always ? undefined : translated?.query;

export const subsetFilter = (
    filter: Filter | undefined,
    arrays: ArrayProperties = new Map(),
    nullFree: ReadonlySet<string> = new Set(),
    structs: StructFields = new Map()
): SearchJsonQueryV2 | undefined => {
    const recurse = (child: Filter): Translated => translate(child, arrays, nullFree, structs, recurse);
    return filter ? queryOf(recurse(filter)) : undefined;
};

/** The Foundry filter for exactly the rows `filter` matches, or `undefined` when Foundry can
 * only answer a superset. `{}` means no filter is needed. Aggregates need an exact filter:
 * extra rows cannot be removed after counting. */
export const exactSubsetFilter = (
    filter: Filter | undefined,
    arrays: ArrayProperties = new Map(),
    nullFree: ReadonlySet<string> = new Set(),
    structs: StructFields = new Map()
): { readonly query?: SearchJsonQueryV2 } | undefined => {
    if (!filter) return {};
    const recurse = (child: Filter): Translated => translate(child, arrays, nullFree, structs, recurse);
    const translated = recurse(filter);
    if (translated === always) return {};
    return translated?.exact ? { query: translated.query } : undefined;
};

/** Report effective placement, including supported OR branches that could not safely be sent. */
export function analyzeSubsetFilter(
    predicate: Filter | undefined,
    arrays: ArrayProperties = new Map(),
    nullFree: ReadonlySet<string> = new Set(),
    structs: StructFields = new Map()
) {
    const translated = new Map<Filter, Translated>();
    const visit = (predicate: Filter): Translated => {
        const result = translate(predicate, arrays, nullFree, structs, visit);
        translated.set(predicate, result);
        return result;
    };
    const query = predicate ? queryOf(visit(predicate)) : undefined;
    const predicates: SourceQueryPlan["predicates"][number][] = [];
    const report = (predicate: Filter, path: readonly number[], allowed: boolean, exact = false): void => {
        const result = allowed ? translated.get(predicate) : undefined;
        // Everything under an exact filter is answered by Foundry, including terms
        // translated together rather than one by one.
        const whole = exact || result === always || (result !== undefined && result.exact);
        if (predicate.kind === "and" || predicate.kind === "or")
            predicate.value.expressions.forEach((child, index) =>
                report(child, [...path, index], result !== undefined, whole)
            );
        else if (predicate.kind === "not")
            report(predicate.value.expression, [...path, 0], result !== undefined, whole);
        else
            predicates.push({
                path,
                execution: whole ? "source" : result ? "candidate" : "adapter",
            });
    };
    if (predicate) report(predicate, [], true);
    return { query, predicates };
}
