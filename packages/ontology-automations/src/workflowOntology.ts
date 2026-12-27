import { schema as s, type ObjectOf } from "@party-stack/ontology-spec";
import { context, eq, field, or, selectField, sub } from "@party-stack/ontology-spec/query/ir";
const properties = {
    id: s.string(),
    action: s.string(),
    requestedBy: s.optional(s.string()),
    runAs: s.string(),
    status: s.oneOf([
        "pending",
        "running",
        "waiting",
        "sleeping",
        "retrying",
        "completed",
        "failed",
        "uncertain",
    ]),
    step: s.integer(),
    steps: s.integer(),
    attempts: s.integer(),
    createdAt: s.timestamp(),
    updatedAt: s.timestamp(),
    wakeAt: s.optional(s.timestamp()),
    finishedAt: s.optional(s.timestamp()),
    failure: s.optional(s.string()),
};

const contract = {
    id: "party-stack.workflow",
    context: { type: s.struct({ user: s.string() }) },
};
/** The client contract. Only the explicitly selected properties of a run
 * are visible to its requester or the execution account. */
export const workflowOntology = s.ontology({
    ...contract,
    objectTypes: { WorkflowRun: s.objectType({ primaryKey: "id", properties }) },
});
export type WorkflowRun = ObjectOf<typeof workflowOntology.Type, "WorkflowRun">;
export interface Submission {
    readonly action: string;
    readonly requestedBy?: string;
}

const document = s.objectType({ primaryKey: "id", properties: { id: s.string(), payload: s.unknown() } });
/** The actual objects being queried and mutated. There is no second
 * status table. The interpreter owns the continuation, never the client.
 * A dispatch is claimed by (id, version). When a lease expires the same
 * run can be claimed again, with a new version fencing the old worker. */
export const executionOntology = s.ontology({
    ...contract,
    objectTypes: {
        WorkflowRun: s.objectType({
            primaryKey: "id",
            properties: {
                ...properties,
                version: s.double(),
                dueAt: s.optional(s.timestamp()),
                observed: s.optional(s.double()),
                program: s.string(),
                input: s.string(),
                continuation: s.optional(s.unknown()),
            },
        }),
        WorkflowProgram: document,
        WorkflowItem: document,
        WorkflowSource: s.objectType({
            primaryKey: "id",
            properties: {
                id: s.string(),
                epoch: s.double(),
                active: s.double(),
            },
        }),
    },
    actionTypes: {
        claim: s.actionType({ parameters: { id: s.string(), version: s.double() }, returnType: s.double() }),
    },
    policy: {
        objects: {
            select: [
                sub("runs", {
                    from: { source: { objectType: "WorkflowRun" }, binding: "r" },
                    where: or(
                        eq(field("r", "requestedBy"), context("user")),
                        eq(field("r", "runAs"), context("user"))
                    ),
                    select: Object.keys(properties).map((k) => selectField(k, field("r", k))),
                }),
            ],
        },
    },
});

export type Execution = ObjectOf<typeof executionOntology.Type, "WorkflowRun">;
export type Source = ObjectOf<typeof executionOntology.Type, "WorkflowSource">;
