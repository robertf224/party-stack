import {
    schema as s,
    implementation,
    projected,
    providerOntology,
    provide,
    type ObjectOf,
} from "@party-stack/ontology-spec";
import { caseWhen, eq as equal, and } from "@party-stack/ontology-spec/query";
import { user, eq, field, selectField, sub } from "@party-stack/ontology-spec/query/ir";
import { module, buildModule, generateMigration, revisionOf } from "@party-stack/ontology-storage/module";
import { contract, properties } from "./workflowOntology.js";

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
export const executionOntology = s.ontology({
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
const migration = generateMigration(legacyExecution, executionOntology, {
    objects: {
        WorkflowRun: ({ dueAt, ...row }) => ({
            ...row,
            readyAt: caseWhen(
                { when: and(equal(row.status, "waiting"), equal(row.dirty, true)), then: row.updatedAt },
                { else: dueAt }
            ),
        }),
    },
});

export type Execution = ObjectOf<typeof executionOntology.Type, "WorkflowRun">;
export type Source = ObjectOf<typeof executionOntology.Type, "WorkflowSource">;

// Only the execution host installs the private implementation. The activity
// contract is a closed projection of those same rows. Adding a continuation
// field cannot widen the module's public surface.
const workflows = module({
    build() {
        const state = implementation({
            ontology: executionOntology,
            migrations: [migration],
            indexes: ({ ordered, membership }) => ({
                ready: ordered("WorkflowRun", (r) => [r.readyAt]),
                interests: membership("WorkflowRun", (r) => r.interests),
                byUser: ordered("WorkflowRun", (r) => [r.requestedBy]),
            }),
        });
        return { state, activity: projected(state, { objectTypes: { WorkflowRun: fields } }) };
    },
});
const component = provide(workflows, {});
export const executionRelease = buildModule(component.state);
export const activitySurface = providerOntology(component.activity);
