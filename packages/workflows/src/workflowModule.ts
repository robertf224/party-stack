import { provide, implementOntology, schema as s } from "@party-stack/ontology-spec";
import { continueDelivery, updateObject } from "@party-stack/ontology-spec/program";
import { user, eq, field, selectField, sub } from "@party-stack/ontology-spec/query/ir";
import { module } from "@party-stack/ontology-storage/module";
import { programAction } from "./programAction.js";
import { contract, workflowActivity, properties } from "./workflowOntology.js";

/** A committed start. Query the activity export for the outcome. */
export const workflowRun = () => s.struct({ runId: s.string() });

// The application decides which fields and which viewers get an activity
// feed. Neither the host nor the delivery queue knows about WorkflowRun.
const fields = Object.keys(properties) as (keyof typeof properties)[];
const event = { ...properties, delivery: s.optional(s.string()) };
const record = { ...properties, next: s.optional(s.subscription()) };
const ontology = s.ontology({
    ...contract,
    objectTypes: { WorkflowRun: s.objectType({ primaryKey: "id", properties: record }) },
    actionTypes: ({ createObject, objectReference }) => ({
        accept: s.actionType({
            parameters: event,
            program: ({ delivery, ...fields }) => [
                createObject("WorkflowRun", { ...fields, next: continueDelivery(delivery) }),
            ],
        }),
        progress: s.actionType({
            parameters: { ...event, id: objectReference("WorkflowRun") },
            program: ({ id, delivery, ...changes }) => [
                updateObject(id, { ...changes, next: continueDelivery(delivery) }),
            ],
        }),
    }),
    policy: {
        objects: {
            select: [
                sub("runs", {
                    from: { source: { objectType: "WorkflowRun" }, binding: "r" },
                    where: eq(field("r", "requestedBy"), user()),
                    select: fields.map((k) => selectField(k, field("r", k))),
                }),
            ],
        },
    },
});

/** The workflow library exports a typed builder for durable
 * actions and a read contract. Only their data is shipped with a release. */
export const workflows = module({
    build() {
        const state = implementOntology(ontology, {
            indexes: ({ ordered }) => ({ byUser: ordered("WorkflowRun", (r) => [r.requestedBy]) }),
        });
        const workflow = programAction(
            {
                name: "workflows",
                state,
                exports: { objectTypes: { WorkflowRun: fields } },
                receive: { accepted: "accept", changed: "progress" },
            },
            { receipt: "runId" }
        );
        return { workflow, activity: workflowActivity };
    },
});

export const workflow = provide(workflows).workflow;
