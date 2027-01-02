import { actionEffects } from "@party-stack/ontology-storage/module";
import { analyzeDelivery, type DeliveryPlan } from "./compiler.js";
import type { OntologyIR } from "@party-stack/ontology-spec";

/** Inspect the whole graph, including untaken branches. Dependencies name
 * value producers. They don't certify that two calls may run concurrently:
 * the destination must independently certify access and receipt support. */
export function programEffects(ir: OntologyIR, plan: DeliveryPlan<unknown>) {
    const operations = analyzeDelivery(ir, plan);
    const errors = new Set<string>();
    const steps = operations.map(({ name, request, dependencies, parent }) => {
        const declared = plan.receivers[name]!;
        const { after, otherwise, each, onTimeout } = declared;
        const step = {
            name,
            dependencies: dependencies.map((index) => operations[index]!.name),
            ...(parent && { parent }),
            ...(after && { after }),
            ...(otherwise && { otherwise }),
            ...(each && { each }),
            ...(onTimeout && { onTimeout }),
        };
        switch (request.kind) {
            case "applyAction":
            case "applyActions": {
                const target = ir.actionTypes.find((action) => action.name === request.action)!;
                const effects = actionEffects(ir, target);
                for (const code of effects.errorCodes) errors.add(code);
                return {
                    ...step,
                    kind: request.kind,
                    actionType: target.name,
                    ...(request.kind === "applyActions" && { concurrency: request.concurrency }),
                    effects,
                };
            }
            case "call":
            case "stream":
                return { ...step, kind: request.kind, function: request.function };
            case "atomic":
                return { ...step, kind: request.kind, effects: actionEffects(ir, request.action) };
            case "waitFor":
                return {
                    ...step,
                    kind: request.kind,
                    query: request.query,
                    ...(declared.request.kind === "waitFor" && {
                        at: declared.request.at,
                        afterMs: declared.request.afterMs,
                    }),
                };
            case "snapshot":
                return { ...step, kind: request.kind, query: request.query };
            case "notify": {
                const source = declared.request;
                if (source.kind === "fail") {
                    errors.add(source.code);
                    return { ...step, kind: source.kind, errorCode: source.code };
                }
                return { ...step, kind: source.kind };
            }
        }
    });
    return { steps, errorCodes: [...errors] };
}
