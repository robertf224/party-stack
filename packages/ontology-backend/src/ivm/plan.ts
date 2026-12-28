import { validateQueryDocument } from "@party-stack/ontology-spec/query/ir";
import { orderedChanges } from "@party-stack/ontology-storage/query";
import { Effect } from "effect";
import { BackendError } from "../errors.js";
import { correlatedQuery } from "./correlatedQuery.js";
import { groupedQuery } from "./groupedQuery.js";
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

/** A single incremental plan for a document. The caller decides whether
 * inputs come from leased replica demand or a local committed snapshot. */
export const planIncremental = Effect.fnUntraced(function* (
    source: InputSource,
    document: QueryDocument,
    settings: PlanOptions,
    limits?: ReadLimits
) {
    const flat = yield* flatPlan(source, document, settings, limits);
    if (flat) return { kind: "flat" as const, ...flat };
    const evaluate =
        (yield* groupedQuery(source, document, settings)) ??
        (yield* correlatedQuery(source, document, settings, limits));
    if (evaluate) return { kind: "relations" as const, evaluate };
});
