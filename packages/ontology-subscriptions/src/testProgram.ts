import { compileSubscriptions, type DeliveryPlan } from "@party-stack/ontology-spec";
import { Effect } from "effect";
import { activateDeliveries } from "./receivers.js";

/** Exercise program authoring against real durable receivers without a host. */
export const useProgram = (...args: Parameters<typeof activateDeliveries>) =>
    Effect.map(activateDeliveries(...args), ({ runner, store }) => ({
        store: {
            ...store,
            // White-box crash probes stop between the claim and the interpreter.
            // Use the same live subscription identity required by the private action.
            claim: (row: { id: string; version: number }) =>
                Effect.gen(function* () {
                    const wake = yield* store.lookup(row.id);
                    return wake ? yield* store.claim(row, wake.subscriptionId) : undefined;
                }),
        },
        state: runner.state,
        start: (program: DeliveryPlan<unknown>, request: Parameters<typeof runner.start>[1]) =>
            Effect.suspend(() => runner.start(compileSubscriptions(args[0].ir, program), request)),
    }));
