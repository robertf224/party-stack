import { field, type Query } from "@party-stack/ontology-storage/tables";
import { identifier, type ObjectColumns } from "./columns.js";
import { compileQuery, orderedExpression, literal, type Dialect } from "./compiler.js";
import type { JoinTarget, StoredIndex } from "@party-stack/ontology-storage/driver";

/** A positive existence test cannot multiply roots. Comparing the canonical keys
 * also handles optional and exceptional strings without a collation assumption.
 * Leave join direction and duplicate elimination to the database optimizer. */
export function compileSemijoin(
    dialect: Dialect,
    layout: ObjectColumns | undefined,
    layouts: ReadonlyMap<string, ObjectColumns>,
    indexes: readonly StoredIndex[],
    query: Query,
    targets: readonly (JoinTarget & {
        readonly indexes: readonly StoredIndex[];
        readonly useIndex?: (name: string) => void;
    })[],
    budget: number,
    useIndex?: (name: string) => void
) {
    if (!layout || !targets.length || targets.length > 32) return;
    const params: (string | number)[] = [];
    const checks: string[] = [];
    for (const t of targets) {
        const related = layouts.get(t.table.name);
        if (!related) return;
        const left = layout.scalar(field(t.rootKey)),
            right = related.scalar(field(t.relatedKey));
        if (!left || !right || left.kind !== right.kind) return;
        // A primary key is always present. SQL NULL on an optional numeric
        // foreign key cannot match it. Nullable-to-nullable joins are excluded.
        if (layout.spec.primaryKey !== t.rootKey && related.spec.primaryKey !== t.relatedKey) return;
        const integer = left.kind === "integer";
        if (!integer && left.kind !== "string") return;
        const rootKey = integer
            ? identifier(left.column)
            : orderedExpression(dialect, layout, indexes, field(t.rootKey), useIndex);
        const relatedKey = integer
            ? identifier(right.column)
            : orderedExpression(dialect, related, t.indexes, field(t.relatedKey), t.useIndex);
        if (!rootKey || !relatedKey) return;
        const inner = compileQuery(
            dialect,
            t.indexes,
            { where: t.where },
            related,
            params.length,
            t.useIndex
        );
        if (!inner.complete) return;
        params.push(...inner.params);
        checks.push(
            `${rootKey} IN (SELECT ${relatedKey} FROM ${identifier(related.name)} WHERE table_name=${literal(dialect, t.table.name)} AND (${inner.condition}))`
        );
    }
    const root = compileQuery(dialect, indexes, query, layout, params.length, useIndex);
    if (!root.complete || params.length + root.params.length > Math.min(500, budget)) return;
    params.push(...root.params);
    return {
        statement: `SELECT ${layout.select} FROM ${identifier(layout.name)} WHERE table_name=${literal(dialect, layout.spec.table)} AND ${checks.join(" AND ")} AND (${root.condition}) ORDER BY ${root.order}${root.pagination}`,
        params,
    };
}
