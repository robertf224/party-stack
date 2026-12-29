import { implementation, onEnter, schema as s } from "@party-stack/ontology-spec";
import {
    createFor,
    deleteObject,
    subscribe,
    updateObject,
    type ObjectParameter,
} from "@party-stack/ontology-spec/program";
import { and, eq, ne, lte, now, queryBuilder } from "@party-stack/ontology-spec/query";
import { workflowAction } from "@party-stack/ontology-subscriptions";
import { connectSchema } from "../spec/index.js";

export const taskType = s.objectType({
    primaryKey: "id",
    properties: { id: s.string(), work: s.subscription() },
});
const selected = {
    connectionId: s.objectReference("OAuthConnection"),
    application: s.objectReference("OAuthApplication"),
    expiresAt: s.optional(s.timestamp()),
};
const create = createFor<{ ConnectTask: typeof taskType }>();
export const taskActions = (task: s.Value<string> & ObjectParameter<typeof taskType>) => ({
    createConnectTask: s.actionType({
        parameters: { id: s.string(), rule: s.subscriptionDefinition() },
        program: ({ id, rule }) => [create("ConnectTask", { id, work: subscribe(rule) })],
    }),
    updateConnectTask: s.actionType({
        parameters: { task, rule: s.subscriptionDefinition() },
        program: ({ task, rule }) => [updateObject(task, { work: subscribe(rule) })],
    }),
    removeConnectTask: s.actionType({
        parameters: { task },
        program: ({ task }) => [deleteObject(task)],
    }),
    expireCredentials: s.actionType({ parameters: {} }),
    renewCredential: s.actionType({ parameters: selected }),
    renewConnection: s.actionType({ parameters: selected, returnType: s.workflowRun() }),
});
const types = connectSchema.objectTypes;
export const renewal = s.optional(s.timestamp());
export const privateInventory = s.ontology({
    objectTypes: {
        ...types,
        ConnectTask: taskType,
        OAuthConnection: s.objectType({
            ...types.OAuthConnection.options,
            properties: { ...types.OAuthConnection.fields, renewAt: renewal },
        }),
    },
    actionTypes: ({ objectReference }) => ({
        ...connectSchema.actionTypes,
        ...taskActions(objectReference("ConnectTask")),
    }),
});

const due = queryBuilder<typeof privateInventory.Type>()
    .from({ c: "OAuthConnection" })
    .where(({ c }) => and(eq(c.status, "active"), ne(c.renewAt, undefined), lte(c.renewAt, now())))
    .select(({ c }) => ({
        connectionId: c.id,
        application: c.application,
        expiresAt: c.accessTokenExpiresAt,
    }));
// Both profiles dispatch the same versioned program. The work description
// contains only identity and deadline, never credentials or a service closure.
export const renewalTask = {
    id: "renew",
    work: onEnter(due, { actionType: "renewConnection", includeExisting: true, concurrency: 4 }),
};
export const renewals = implementation({
    ontology: privateInventory,
    indexes: ({ ordered }) => ({ renewals: ordered("OAuthConnection", (c) => [c.renewAt]) }),
    actions: {
        renewConnection: {
            component: workflowAction,
            run: ({ parameters, applyAction }) => {
                applyAction("renewCredential", parameters);
            },
        },
    },
});
