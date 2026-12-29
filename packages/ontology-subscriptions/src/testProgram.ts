import { lowerWorkflow, type WorkflowProgram } from "@party-stack/ontology-spec";
import { Effect } from "effect";
import { activateDeliveries, type DeliveryRunner } from "./receivers.js";

/** Exercise program authoring against real durable receivers without a host. */
export const useProgram = (...args: Parameters<typeof activateDeliveries>) =>
    Effect.map(activateDeliveries(...args), (runner) => ({
        state: runner.state,
        start: <P extends Record<string, unknown>>(
            program: WorkflowProgram<P>,
            request: Parameters<DeliveryRunner["start"]>[1]
        ) => Effect.suspend(() => runner.start(lowerWorkflow(args[0].ir, program), request)),
    }));
