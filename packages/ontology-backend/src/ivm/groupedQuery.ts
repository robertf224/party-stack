import {
    equalValues,
    field as expression,
    selectField,
    validateQueryDocument,
} from "@party-stack/ontology-spec/query/ir";
import {
    evaluateQuery,
    field,
    filterField,
    type AggregateQuery,
    type Order,
} from "@party-stack/ontology-storage";
import { groupChanges, orderedChanges, type GroupValue } from "@party-stack/ontology-storage/query";
import { Table } from "@party-stack/ontology-storage/tables";
import { Effect } from "effect";
import { requiredFields } from "../readFields.js";
import { prepareInputs, inputBinding, boundedInput } from "./inputPlan.js";
import { projectFields } from "./projection.js";
import type { BackendError } from "../index.js";
import type { LiveQueryChange } from "../queryChanges.js";
import type { ReadLimits } from "../readLimits.js";
import type { InputSource, PlanOptions } from "./inputPlan.js";
import type { Entity, IncrementalQuery, Read } from "./queryInput.js";
import type { OntologyIR, Expression, QueryDocument } from "@party-stack/ontology-spec";

const scans = Table.make<unknown>({ name: "group-input" });

// Reuse the same ordered data for any number of extrema and quantiles.
// Percentile coerces bigint to number. Never reuse such a tree for exact
// extrema, even if every value in the current input is small.
function measureIndexes(query: AggregateQuery, object: OntologyIR["objectTypes"][number]) {
    const indexes: { position: number; numeric: boolean; expression: unknown; where: unknown }[] = [];
    return query.measures.map(({ expression: e }, position) => {
        if (e.kind !== "min" && e.kind !== "max" && e.kind !== "percentile") return position;
        const { expression, where } = e.value;
        const path = filterField(expression)?.path;
        const property =
            path?.length === 1 ? object.properties.find((p) => p.name === path[0])?.type : undefined;
        const type = property?.kind === "optional" ? property.value.type : property;
        const numeric =
            e.kind === "percentile" ||
            type?.kind === "integer" ||
            type?.kind === "float" ||
            type?.kind === "double";
        const same = indexes.find(
            (i) =>
                i.numeric === numeric && equalValues(i.expression, expression) && equalValues(i.where, where)
        );
        if (same) return same.position;
        indexes.push({ position, numeric, expression, where });
        return position;
    });
}

/** A resident aggregate never asks an upstream for every row. Use the
 * snapshot executor's exact lowering, including its per-measure filters.
 * A pull-through group acquires the filtered inputs. Its output limit
 * cannot bound the number of objects contributing to a group.
 * More general projections can still use the ordinary query executor. */
export const groupPlans = Effect.fnUntraced(function* (
    source: InputSource,
    document: QueryDocument,
    settings: PlanOptions,
    limits?: ReadLimits
) {
    if (
        (settings.readFrom !== "local" && settings.readFrom !== "replica") ||
        !document.select.length ||
        !document.select.every((item) => item.kind === "sub" && item.value.query.groupBy)
    )
        return;
    if (validateQueryDocument(source.ir, document, { sources: source.sources }).length) return;
    const executor = yield* prepareInputs(source, document, settings);
    const plans = [];
    // Roots can share a physical input. Retain the union of the columns
    // those reductions consume. Predicates run before this projection.
    const fields = new Map<string, Set<string>>();
    for (const item of document.select) {
        if (item.kind !== "sub") return;
        const { query, cardinality, name } = item.value;
        const { groupBy, from, page } = query;
        const objectType = from.source.objectType;
        if (
            !objectType ||
            !groupBy ||
            from.source.related ||
            page?.after ||
            query.accuracy === "approximate" ||
            (cardinality === "one" && groupBy.keys.length && page?.limit !== 1)
        )
            return;
        const plan = yield* executor
            .lowerGroup({ ...query, groupBy }, new Map())
            .pipe(
                Effect.catch((error) =>
                    error.kind === "NotImplemented" ? Effect.succeed(undefined) : Effect.fail(error)
                )
            );
        if (!plan) return;
        // Keep keys and measures in separate namespaces. A user can
        // legitimately name a group key m0, the first internal measure name.
        const path = (e: Expression) => {
            const measure = plan.measureOf.get(e);
            if (measure) return ["measures", measure];
            if (
                e.kind === "getAt" &&
                e.value.source.kind === "localReference" &&
                e.value.source.value.name === groupBy.binding
            )
                return ["keys", ...e.value.path];
            return;
        };
        const orderBy: Order[] = [];
        for (const order of query.orderBy ?? []) {
            const parts = path(order.expression);
            if (!parts) return;
            orderBy.push({ field: field(...parts), direction: order.direction, nulls: order.nulls });
        }
        const select = [];
        for (const part of query.select) {
            if (part.kind !== "field") return;
            const e = part.value.expression;
            const parts = path(e);
            if (parts) select.push(selectField(part.value.name, expression("row", ...parts)));
            else if (e.kind === "literal") select.push(part);
            else return;
        }
        const project = projectFields(select, "row");
        if (!project) return;
        const binding = inputBinding(source, from.source.ontology, limits);
        const object = binding.ir.objectTypes.find((t) => t.name === objectType)!;
        const scan = { objectType, query: plan.query.where ? { where: plan.query.where } : undefined };
        const key = scans.encode([from.source.ontology, scan]);
        const columns = fields.get(key) ?? new Set<string>();
        fields.set(key, columns);
        for (const name of requiredFields(plan.query.keys, plan.query.measures)) columns.add(name);
        plans.push({
            columns,
            ontology: from.source.ontology,
            name,
            cardinality,
            page,
            orderBy,
            project,
            query: plan.query,
            objectType,
            indexes: measureIndexes(plan.query, object),
            request: boundedInput(scan, object.primaryKey, settings, binding),
        });
    }
    return plans.map(({ columns, request, ...plan }) => ({
        ...plan,
        request: { ...request, retain: [...columns] },
    }));
});
export function startGroups(
    plans: NonNullable<Effect.Success<ReturnType<typeof groupPlans>>>
): IncrementalQuery {
    const readers = plans.map((plan) => {
        const { name, cardinality, project, orderBy, page } = plan;
        const groups = groupChanges(plan.query);
        const output = orderedChanges<GroupValue, Entity>(
            { orderBy },
            (row, previous) => project(row.value, previous),
            page
        );
        const request = plan.request;
        let initialized = false;
        return Effect.fnUntraced(function* (read: Read) {
            const input = yield* read(request, name);
            return (roots: Record<string, LiveQueryChange>) => {
                const { rows, removed } = groups(input.before, input.current);
                const delta = initialized
                    ? output.update(rows, removed)
                    : output.start(evaluateQuery(rows, { orderBy }));
                if (!initialized || delta.rows.length || delta.removed.length) {
                    roots[name] =
                        cardinality === "one"
                            ? { kind: "value", value: delta.rows[0]?.value }
                            : { kind: "rows", ...delta };
                }
                initialized = true;
            };
        });
    });
    return Effect.fnUntraced(function* (read: Read) {
        const commits = yield* Effect.forEach(readers, (plan) => plan(read), { concurrency: "unbounded" });
        return () => {
            const roots: Record<string, LiveQueryChange> = Object.create(null);
            for (const commit of commits) commit(roots);
            return roots;
        };
    });
}
