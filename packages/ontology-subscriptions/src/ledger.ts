import {
    lowerProgram,
    type DeliveryProgram,
    type DeliveryPlan,
    type OntologyIR,
    schema as s,
    implementation,
    type ObjectOf,
} from "@party-stack/ontology-spec";
import { caseWhen, eq as equal, and } from "@party-stack/ontology-spec/query";
import { user, eq, field, selectField, sub } from "@party-stack/ontology-spec/query/ir";
import { buildModule, generateMigration, revisionOf } from "@party-stack/ontology-storage/module";
import { properties } from "./events.js";

// Persistent v1 layout. These names predate component deliveries. They are
// storage identifiers only and are never exported as an application ontology.
/** Decode an already authenticated, immutable v1 definition without
 * changing its saved digest, step identities or idempotency keys. */
export const decodeDelivery = (ir: OntologyIR, data: DeliveryPlan<unknown> | DeliveryProgram<unknown>) =>
    "receivers" in data ? data : lowerProgram(ir, data);
const contract = { id: "party-stack.workflow", user: s.string() };
export const records = {
    receipt: "WorkflowRun",
    source: "WorkflowSource",
    definition: "WorkflowProgram",
    item: "WorkflowItem",
} as const;
const fields = Object.keys(properties) as (keyof typeof properties)[];
const document = s.objectType({ primaryKey: "id", properties: { id: s.string(), payload: s.unknown() } });
const details = {
    // Only the interpreter sees the waiting query's dependencies.
    interests: s.list(s.string()),
    dirty: s.boolean(),
    program: s.string(),
    input: s.string(),
    continuation: s.optional(s.unknown()),
};
const related = {
    WorkflowProgram: document,
    WorkflowItem: document,
    WorkflowSource: s.objectType({
        primaryKey: "id",
        properties: {
            id: s.string(),
            active: s.double(),
        },
    }),
};
const policy = {
    objects: {
        select: [
            sub("runs", {
                from: { source: { objectType: "WorkflowRun" }, binding: "r" },
                where: eq(field("r", "requestedBy"), user()),
                select: fields.map((k) => selectField(k, field("r", k))),
            }),
        ],
    },
};

// The previous adoption contract has separate timer and changed-wait queues.
export const legacyExecution = s.ontology({
    ...contract,
    objectTypes: {
        WorkflowRun: s.objectType({
            primaryKey: "id",
            properties: { ...properties, version: s.double(), dueAt: s.optional(s.timestamp()), ...details },
        }),
        ...related,
    },
    policy,
});

/** A time boundary, a data change and an expired dispatch lease all mean
 * the same thing to the scheduler. A run occupies at most one queue slot. */
export const embeddedExecution = s.ontology({
    ...contract,
    objectTypes: {
        WorkflowRun: s.objectType({
            primaryKey: "id",
            properties: {
                ...properties,
                version: s.double(),
                readyAt: s.optional(s.timestamp()),
                ...details,
            },
        }),
        ...related,
    },
    policy,
});

export const previousExecution = revisionOf(legacyExecution);
// Old executions embedded the lease, interests and incoming writes in
// the continuation. Keep them through the schema switch until the adoption
// transaction can issue real handles. New executions never write this field.
const layout = {
    ...contract,
    objectTypes: {
        ...related,
        WorkflowSource: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), active: s.double(), adopted: s.optional(s.boolean()) },
        }),
        WorkflowRun: s.objectType({
            primaryKey: "id",
            properties: {
                ...properties,
                version: s.double(),
                wake: s.optional(s.subscription()),
                program: details.program,
                input: details.input,
                continuation: details.continuation,
                legacySchedule: s.optional(
                    s.struct({
                        at: s.optional(s.timestamp()),
                        interests: details.interests,
                        dirty: details.dirty,
                    })
                ),
            },
        }),
    },
    policy,
} as const;
export const handleExecution = s.ontology(layout);
// A private action consumes one wake and advances one instruction. Keep the
// prior contract so switching a live installation never changes pending handles.
export const executionOntology = s.ontology({
    ...layout,
    actionTypes: { resume: s.actionType({ parameters: { id: s.string(), version: s.double() } }) },
});
export const resumeBinding = { external: "resume", version: "1" } as const;
const migrations = [
    generateMigration(legacyExecution, embeddedExecution, {
        objects: {
            WorkflowRun: ({ dueAt, ...row }) => ({
                ...row,
                readyAt: caseWhen(
                    { when: and(equal(row.status, "waiting"), equal(row.dirty, true)), then: row.updatedAt },
                    { else: dueAt }
                ),
            }),
        },
    }),
    generateMigration(embeddedExecution, handleExecution, {
        objects: {
            WorkflowRun: ({ readyAt, interests, dirty, ...row }) => ({
                ...row,
                legacySchedule: { at: readyAt, interests, dirty },
            }),
        },
    }),
    generateMigration(handleExecution, executionOntology),
];

export type Execution = ObjectOf<typeof executionOntology.Type, "WorkflowRun">;
export type Source = ObjectOf<typeof executionOntology.Type, "WorkflowSource">;

// This receipt ledger is inaccessible to user code. A component that
// needs an activity view maintains its own ordinary objects via actions.
export const executionRelease = buildModule(
    implementation(executionOntology, {
        actionTypes: { resume: resumeBinding },
        migrations,
        indexes: ({ ordered }) => ({ byUser: ordered("WorkflowRun", (r) => [r.requestedBy]) }),
    })
);
