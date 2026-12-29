import { validateQueryDocument } from "@party-stack/ontology-spec/query/ir";
import { orderedChanges } from "@party-stack/ontology-storage/query";
import { Effect } from "effect";
import { BackendError } from "../errors.js";
import { correlationPlan, startCorrelation } from "./correlatedQuery.js";
import { groupPlans, startGroups } from "./groupedQuery.js";
import {
    exactInput,
    inputBinding,
    boundedInput,
    prepareInputs,
    type InputSource,
    type PlanOptions,
} from "./inputPlan.js";
import { projectFields } from "./projection.js";
import type { ReadLimits } from "../readLimits.js";
import type { QueryDocument } from "@party-stack/ontology-spec";
type Value = Record<string, unknown>;

/** The same object scan that supplies coverage can drive a projection directly.
 * Only accept paths whose semantics are identical to the general executor.
 * Declining happens before acquiring demand, and never hides a read error. */
export const flatPlan = Effect.fnUntraced(function* (
    source: InputSource,
    document: QueryDocument,
    settings: PlanOptions,
    limits?: ReadLimits
) {
    const item = document.select[0];
    if (document.select.length !== 1 || item?.kind !== "sub" || item.value.cardinality !== "many") return;
    const { from, select } = item.value.query;
    const project = projectFields(select, from.binding);
    if (!project) return;
    const issues = validateQueryDocument(source.ir, document, { sources: source.sources });
    if (issues.length)
        return yield* new BackendError({
            operation: "query",
            kind: "InvalidRequest",
            retryable: false,
            message: "Invalid query definition.",
            issues,
        });
    const compiled = yield* exactInput(yield* prepareInputs(source, document, settings), item.value.query);
    if (!compiled) return;
    const binding = inputBinding(source, from.source.ontology, limits);
    const pk = binding.ir.objectTypes.find((t) => t.name === compiled.objectType)!.primaryKey;
    const request = boundedInput(compiled, pk, settings, binding);
    const state = orderedChanges<Value, Value>(request.scan.query ?? {}, (row, previous) =>
        project(row.value, previous)
    );

    return {
        name: item.value.name,
        state,
        project,
        request,
        limit: compiled.query?.limit,
    };
});

/** Compile physical inputs independently of their lifetime. Clock ticks
 * rebind the root predicates without replacing any maintained results. */
export const lowerIncremental = Effect.fnUntraced(function* (
    source: InputSource,
    document: QueryDocument,
    settings: PlanOptions,
    limits?: ReadLimits
) {
    const flat = yield* flatPlan(source, document, settings, limits);
    if (flat) return { kind: "flat" as const, ...flat };
    const groups = yield* groupPlans(source, document, settings, limits);
    if (groups) return { kind: "groups" as const, groups };
    const relation = yield* correlationPlan(source, document, settings, limits);
    if (relation) return { kind: "correlation" as const, relation };
});

type Lowered = NonNullable<Effect.Success<ReturnType<typeof lowerIncremental>>>;

export function startIncremental(plan: Lowered, settings: PlanOptions) {
    if (plan.kind === "flat") return plan;
    const evaluate =
        plan.kind === "groups" ? startGroups(plan.groups) : startCorrelation(plan.relation, settings);
    return { kind: "relations" as const, evaluate };
}

export function rootScans(plan: Lowered) {
    const roots = plan.kind === "groups" ? plan.groups : [plan.kind === "flat" ? plan : plan.relation];
    return new Map(roots.map(({ name, request }) => [name, request.scan]));
}

export const planIncremental = Effect.fnUntraced(function* (
    source: InputSource,
    document: QueryDocument,
    settings: PlanOptions,
    limits?: ReadLimits
) {
    const plan = yield* lowerIncremental(source, document, settings, limits);
    if (plan) return startIncremental(plan, settings);
});
