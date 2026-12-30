import {
    type DeliveryRequest,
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
/** Migrate only authenticated v1 receipts. Preserve their original digest,
 * indices and keys even when a new step is added to the installed code. */
type Legacy = Pick<DeliveryPlan<unknown>, "parameters"> & {
    steps: readonly (
        | DeliveryRequest
        | {
              kind: "invoke";
              action: string;
              parameters: Extract<DeliveryRequest, { kind: "applyAction" }>["parameters"];
          }
    )[];
    result?: NonNullable<DeliveryPlan["receivers"][string]["output"]>;
};
export function decodeDelivery(ir: OntologyIR, data: DeliveryPlan<unknown> | Legacy): DeliveryPlan<unknown> {
    if ("receivers" in data) return data;
    return {
        parameters: data.parameters,
        entry: "$step0",
        receivers: Object.fromEntries(
            data.steps.map((step, index) => {
                const request = step.kind === "invoke" ? { ...step, kind: "applyAction" as const } : step;
                const save =
                    request.kind === "call" ||
                    (request.kind === "applyAction" &&
                        ir.actionTypes.find((a) => a.name === request.action)?.returnType);
                const name = "$step" + index;
                return [
                    name,
                    {
                        request,
                        ...(save && { save: name }),
                        ...(index + 1 < data.steps.length
                            ? { then: "$step" + (index + 1) }
                            : { output: data.result }),
                    },
                ];
            })
        ),
    };
}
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
const receipt = {
    ...properties,
    version: s.double(),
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
};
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
                ...receipt,
                wake: s.optional(s.subscription()),
            },
        }),
    },
    policy,
} as const;
// The previous release exposed a private "resume" action solely for
// the deadline queue. The handle, version and receipt already fence every
// claim. Older installations upgrade without rewriting pending deliveries.
export const handleExecution = s.ontology(layout);
export const previousLedger = s.ontology({
    ...layout,
    actionTypes: { resume: s.actionType({ parameters: { id: s.string(), version: s.double() } }) },
});
const ledger = {
    ...layout,
    objectTypes: {
        ...layout.objectTypes,
        WorkflowProgram: s.objectType({
            primaryKey: "id",
            // Legacy programs have independent receipt retention. Only
            // owner-bound receipts participate in reference counting.
            properties: { id: s.string(), payload: s.unknown(), owners: s.optional(s.double()) },
        }),
    },
} as const;
export const executionOntology = s.ontology(ledger);
// There is exactly one subscription per continuation. When an application
// owns it, its receipt is a checkpoint, never another scheduled object.
const checkpointOntology = s.ontology({
    ...ledger,
    objectTypes: {
        ...ledger.objectTypes,
        WorkflowRun: s.objectType({ primaryKey: "id", properties: receipt }),
    },
});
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
    generateMigration(handleExecution, previousLedger),
    generateMigration(previousLedger, executionOntology),
];

export type Execution = ObjectOf<typeof executionOntology.Type, "WorkflowRun">;
export type Source = ObjectOf<typeof executionOntology.Type, "WorkflowSource">;

// This receipt ledger is inaccessible to user code. A component that
// needs an activity view maintains its own ordinary objects via actions.
export const executionRelease = buildModule(
    implementation(executionOntology, {
        migrations,
        indexes: ({ ordered }) => ({ byUser: ordered("WorkflowRun", (r) => [r.requestedBy]) }),
    })
);

export const checkpointRelease = buildModule(
    implementation(checkpointOntology, {
        migrations: [
            ...migrations,
            generateMigration(executionOntology, checkpointOntology, {
                objects: { WorkflowRun: ({ wake: _, ...row }) => row },
            }),
        ] as const,
    })
);
