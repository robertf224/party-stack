import { scalarKey } from "@party-stack/ontology-storage/driver";
import type { NativeKey } from "./columns.js";
import type { ComparisonKind, FilterOperand } from "@party-stack/ontology-storage/tables";

export const operators = { eq: "=", ne: "<>", lt: "<", lte: "<=", gt: ">", gte: ">=" };
type BindNumber = (n: number) => string;

export function scalarLiteral(value: number | boolean, number: BindNumber) {
    return typeof value === "boolean" ? (value ? "TRUE" : "FALSE") : number(value);
}

// Every predicate returns true or false, even underneath NOT, with the
// portable ordering undefined < null < boolean < number. Schema-checked
// optional properties can store only the first of those two empty states.
function includeAbsent(column: NativeKey, predicate: string, include: boolean) {
    if (!column.optional) return predicate;
    return include
        ? `(${column.column} IS NULL OR ${predicate})`
        : `(${column.column} IS NOT NULL AND ${predicate})`;
}

export function nativeMembership(column: NativeKey, values: readonly unknown[], number: BindNumber) {
    const matching: string[] = [];
    for (const value of new Set(values))
        if (
            (typeof value === "number" && column.kind === "number") ||
            (typeof value === "boolean" && column.kind === "boolean")
        )
            matching.push(scalarLiteral(value, number));
    const absent = values.includes(undefined);
    if (!matching.length) return column.optional && absent ? `${column.column} IS NULL` : "1=0";
    return includeAbsent(column, `${column.column} IN (${matching.join(",")})`, absent);
}

function test(kind: ComparisonKind, a: string, b: string) {
    switch (kind) {
        case "lt":
            return a < b;
        case "lte":
            return a <= b;
        case "gt":
            return a > b;
        case "gte":
            return a >= b;
        case "eq":
            return a === b;
        case "ne":
            return a !== b;
    }
}

const reverse = { eq: "eq", ne: "ne", lt: "gt", lte: "gte", gt: "lt", gte: "lte" } as const;
export function nativeComparison(
    kind: ComparisonKind,
    left: FilterOperand,
    right: FilterOperand,
    a: NativeKey | undefined,
    b: NativeKey | undefined,
    number: BindNumber
): string | undefined {
    if (a && b) {
        if (a.kind !== b.kind) return;
        const x = a.column,
            y = b.column;
        const comparison = `${x} ${operators[kind]} ${y}`;
        if (!a.optional && !b.optional) return comparison;
        const terms = [`(${x} IS NOT NULL AND ${y} IS NOT NULL AND ${comparison})`];
        if (a.optional && b.optional && test(kind, "0", "0")) terms.push(`(${x} IS NULL AND ${y} IS NULL)`);
        if (a.optional && test(kind, "0", "1")) terms.push(`(${x} IS NULL AND ${y} IS NOT NULL)`);
        if (b.optional && test(kind, "1", "0")) terms.push(`(${x} IS NOT NULL AND ${y} IS NULL)`);
        return `(${terms.join(" OR ")})`;
    }
    const column = a ?? b;
    const operand = a ? right : left;
    if (!column || operand.kind !== "literal") return;
    const operator = a ? kind : reverse[kind];
    const value = operand.value;
    const bound = scalarKey(value);
    const absent = test(operator, "0", bound);
    if (
        (typeof value === "number" && column.kind === "number") ||
        (typeof value === "boolean" && column.kind === "boolean")
    )
        return includeAbsent(
            column,
            `${column.column} ${operators[operator]} ${scalarLiteral(value, number)}`,
            absent
        );
    // Cross-type comparisons are constant for every present value. In
    // particular, a separate null literal cannot match a missing property.
    const present = test(operator, scalarKey(column.kind === "number" ? 0 : false), bound);
    if (!column.optional || absent === present) return present ? "1=1" : "1=0";
    return `${column.column} IS ${absent ? "" : "NOT "}NULL`;
}
