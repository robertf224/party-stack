import { field as expression, selectField, validateQueryDocument } from "@party-stack/ontology-spec/query/ir";
import { evaluateQuery, field, type Order } from "@party-stack/ontology-storage";
import { groupChanges, orderedChanges, type GroupValue } from "@party-stack/ontology-storage/query";
import { Effect } from "effect";
import { prepareInputs } from "./inputPlan.js";
import { projectFields } from "./projection.js";
import type { BackendError } from "../index.js";
import type { LiveQueryChange } from "../queryChanges.js";
import type { InputSource, PlanOptions } from "./inputPlan.js";
import type { Entity, IncrementalQuery, Read } from "./queryInput.js";
import type { Expression, QueryDocument } from "@party-stack/ontology-spec";

/** A resident aggregate never asks an upstream for every row. Use the
 * snapshot executor's exact lowering, including its per-measure filters.
 * More general projections can still use the ordinary query executor. */
export const groupPlans = Effect.fnUntraced(function* (
    source: InputSource,
    document: QueryDocument,
    settings: PlanOptions
) {
    if (
        settings.readFrom !== "local" ||
        !document.select.length ||
        !document.select.every((item) => item.kind === "sub" && item.value.query.groupBy)
    )
        return;
    if (validateQueryDocument(source.ir, document, { sources: source.sources }).length) return;
    const executor = yield* prepareInputs(source, document, settings);
    const plans = [];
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
        plans.push({
            ontology: from.source.ontology,
            name,
            cardinality,
            page,
            orderBy,
            project,
            query: plan.query,
            objectType,
        });
    }
    return plans;
});
export const groupedQuery = Effect.fnUntraced(function* (
    source: InputSource,
    document: QueryDocument,
    settings: PlanOptions
): Effect.fn.Return<IncrementalQuery | undefined, BackendError> {
    const plans = yield* groupPlans(source, document, settings);
    if (!plans) return;
    const readers = plans.map((plan) => {
        const { name, cardinality, objectType, project, orderBy, page } = plan;
        const groups = groupChanges(plan.query);
        const output = orderedChanges<GroupValue, Entity>(
            { orderBy },
            (row, previous) => project(row.value, previous),
            page
        );
        const request = {
            ontology: plan.ontology,
            scan: { objectType, query: plan.query.where ? { where: plan.query.where } : undefined },
        };
        let initialized = false;
        return Effect.fnUntraced(function* (read: Read) {
            const input = yield* read(request);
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
});
