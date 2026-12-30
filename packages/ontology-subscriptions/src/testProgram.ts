import { lowerProgram, type DeliveryProgram } from "@party-stack/ontology-spec";
import { Effect } from "effect";
import { activateDeliveries, type DeliveryRunner } from "./receivers.js";

/** Exercise program authoring against real durable receivers without a host. */
export const useProgram = (...args: Parameters<typeof activateDeliveries>) =>
    Effect.map(activateDeliveries(...args), ({ runner, store }) => ({
        store: {
            ...store,
            // White-box crash probes stop between the claim and the interpreter.
            // Use the same live subscription identity required by the private action.
            claim: (row: { id: string; version: number }) =>
                Effect.gen(function* () {
                    const current = yield* store.database.storage.read((tx) => tx.get("WorkflowRun", row.id));
                    const wake = current?.wake as { subscriptionId: string } | undefined;
                    return wake ? yield* store.claim(row, wake.subscriptionId) : undefined;
                }),
        },
        state: runner.state,
        start: <P extends Record<string, unknown>>(
            program: DeliveryProgram<P>,
            request: Parameters<DeliveryRunner["start"]>[1]
        ) => Effect.suspend(() => runner.start(lowerProgram(args[0].ir, program), request)),
    }));
