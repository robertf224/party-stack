import { ontologyDefinitionSignature } from "@party-stack/ontology-storage";
import { moduleObjects, type ModuleObject } from "@party-stack/ontology-storage/module";
import { Effect } from "effect";
import { compileMonitor, type MonitorPlan } from "../automate/monitor.js";
import { foundryAutomateOntology } from "../automate/ontology.js";
import type { ModuleRelease, SubscriptionDefinition } from "@party-stack/ontology-spec";

export type FoundryAutomationPlan = MonitorPlan & {
    /** Display names need not be unique. The source is the actual owning property. */
    readonly source: {
        readonly ontology?: string;
        readonly objectType: string;
        readonly key: string | number;
        readonly property: string;
    };

    readonly create?: {
        readonly name: "createAutomation";
        readonly parameters: { readonly title: string; readonly definition: SubscriptionDefinition };
    };
};

/** A provider resource is explicit. A domain object with a timer (even one
 * named Automation) must never silently disappear into a monitor. */
export function isFoundryAutomation(row: ModuleObject) {
    return (
        !!row.target &&
        row.objectType === "Automation" &&
        ontologyDefinitionSignature(row.target) === ontologyDefinitionSignature(foundryAutomateOntology)
    );
}

/** Only the system contract maps to a native create. The deployment key
 * identifies the intent. The create action returns the actual Foundry RID. */
export const planFoundryAutomations = Effect.fn("Foundry.planAutomations")(function* (
    release: ModuleRelease,
    ontologyRid: string
) {
    const slots = moduleObjects(release.manifest).flatMap((row) =>
        Object.entries(row.subscriptions).map(([property, definition]) => ({ row, property, definition }))
    );
    return yield* Effect.forEach(slots, ({ row, property, definition }) =>
        Effect.gen(function* (): Effect.fn.Return<FoundryAutomationPlan> {
            const source = {
                ...(row.target && { ontology: row.target.id }),
                objectType: row.objectType,
                key: row.key,
                property,
            };
            const title = row.properties.title;
            if (!isFoundryAutomation(row) || typeof title !== "string")
                return {
                    source,
                    name: String(row.key),
                    release: release.id,
                    ontologyRid,
                    kind: "unsupported",
                    reason: "shape",
                };
            const parameters = { title, definition };
            const plan = yield* compileMonitor(release, ontologyRid, parameters);
            return plan.kind === "unsupported"
                ? { ...plan, source }
                : { ...plan, source, create: { name: "createAutomation", parameters } };
        })
    );
});
