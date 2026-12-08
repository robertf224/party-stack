import { Schema } from "effect";

/*
 * Salesforce REST API shapes used by Party Stack. Responses are decoded with these schemas.
 * Describes and records keep the fields they don't name, so callers can still read them.
 */

const Rest = [Schema.Record(Schema.String, Schema.Unknown)] as const;

export const SalesforcePicklistValue = Schema.Struct({
    active: Schema.Boolean,
    defaultValue: Schema.Boolean,
    label: Schema.NullOr(Schema.String),
    value: Schema.String,
});
export type SalesforcePicklistValue = typeof SalesforcePicklistValue.Type;

export const SalesforceFieldDescribe = Schema.StructWithRest(
    Schema.Struct({
        autoNumber: Schema.Boolean,
        calculated: Schema.Boolean,
        createable: Schema.Boolean,
        defaultedOnCreate: Schema.Boolean,
        inlineHelpText: Schema.optional(Schema.NullOr(Schema.String)),
        label: Schema.String,
        name: Schema.String,
        nillable: Schema.Boolean,
        picklistValues: Schema.Array(SalesforcePicklistValue),
        referenceTo: Schema.optional(Schema.Array(Schema.String)),
        relationshipName: Schema.optional(Schema.NullOr(Schema.String)),
        type: Schema.String,
        updateable: Schema.Boolean,
    }),
    Rest
);
export type SalesforceFieldDescribe = typeof SalesforceFieldDescribe.Type;

export const SalesforceSObjectDescribe = Schema.StructWithRest(
    Schema.Struct({
        createable: Schema.Boolean,
        deletable: Schema.Boolean,
        fields: Schema.Array(SalesforceFieldDescribe),
        label: Schema.String,
        labelPlural: Schema.String,
        name: Schema.String,
        queryable: Schema.Boolean,
        updateable: Schema.Boolean,
    }),
    Rest
);
export type SalesforceSObjectDescribe = typeof SalesforceSObjectDescribe.Type;

export const SalesforceGlobalSObjectSummary = Schema.StructWithRest(
    Schema.Struct({
        label: Schema.String,
        labelPlural: Schema.String,
        name: Schema.String,
        queryable: Schema.Boolean,
    }),
    Rest
);
export type SalesforceGlobalSObjectSummary = typeof SalesforceGlobalSObjectSummary.Type;

export const SalesforceGlobalDescribe = Schema.Struct({
    encoding: Schema.optional(Schema.String),
    maxBatchSize: Schema.optional(Schema.Number),
    sobjects: Schema.Array(SalesforceGlobalSObjectSummary),
});
export type SalesforceGlobalDescribe = typeof SalesforceGlobalDescribe.Type;

/** A record: its fields, and `attributes` naming its type and URL. */
export const SalesforceRecord = Schema.StructWithRest(
    Schema.Struct({
        attributes: Schema.optional(
            Schema.Struct({ type: Schema.optional(Schema.String), url: Schema.optional(Schema.String) })
        ),
    }),
    Rest
);
export type SalesforceRecord = typeof SalesforceRecord.Type;

/** A page of SOQL results. `nextRecordsUrl` continues it with `queryMore`. */
export const SalesforceQueryResult = Schema.Struct({
    done: Schema.Boolean,
    nextRecordsUrl: Schema.optional(Schema.String),
    records: Schema.Array(SalesforceRecord),
    totalSize: Schema.Number,
});
export type SalesforceQueryResult = typeof SalesforceQueryResult.Type;

export const SalesforceIssue = Schema.Struct({
    statusCode: Schema.optional(Schema.String),
    message: Schema.optional(Schema.String),
    fields: Schema.optional(Schema.Array(Schema.String)),
});
export type SalesforceIssue = typeof SalesforceIssue.Type;

export const SalesforceSaveResult = Schema.Struct({
    id: Schema.optional(Schema.String),
    success: Schema.Boolean,
    errors: Schema.Array(SalesforceIssue),
});
export type SalesforceSaveResult = typeof SalesforceSaveResult.Type;

/**
 * Invocable actions: Flows and standard actions.
 * @see https://developer.salesforce.com/docs/atlas.en-us.api_action.meta/api_action/actions_intro.htm
 */
export const SalesforceInvocableActionSummary = Schema.Struct({
    name: Schema.String,
    label: Schema.optional(Schema.String),
    type: Schema.optional(Schema.String),
    url: Schema.optional(Schema.String),
});
export type SalesforceInvocableActionSummary = typeof SalesforceInvocableActionSummary.Type;

export const SalesforceInvocableActionParameter = Schema.Struct({
    name: Schema.String,
    label: Schema.optional(Schema.String),
    type: Schema.optional(Schema.NullOr(Schema.String)),
    description: Schema.optional(Schema.NullOr(Schema.String)),
    required: Schema.optional(Schema.Boolean),
    maxOccurs: Schema.optional(Schema.NullOr(Schema.Number)),
    picklistValues: Schema.optional(Schema.NullOr(Schema.Array(SalesforcePicklistValue))),
    apexClass: Schema.optional(Schema.NullOr(Schema.String)),
    sobjectType: Schema.optional(Schema.NullOr(Schema.String)),
    /** Salesforce uses this casing on some Flow input describes. */
    sObjectType: Schema.optional(Schema.NullOr(Schema.String)),
});
export type SalesforceInvocableActionParameter = typeof SalesforceInvocableActionParameter.Type;

export const SalesforceInvocableActionDescribe = Schema.Struct({
    name: Schema.String,
    label: Schema.optional(Schema.String),
    description: Schema.optional(Schema.NullOr(Schema.String)),
    type: Schema.optional(Schema.String),
    category: Schema.optional(Schema.NullOr(Schema.String)),
    inputs: Schema.optional(Schema.Array(SalesforceInvocableActionParameter)),
    outputs: Schema.optional(Schema.Array(SalesforceInvocableActionParameter)),
});
export type SalesforceInvocableActionDescribe = typeof SalesforceInvocableActionDescribe.Type;

/** Salesforce lists actions as an array, as `{ actions }`, or as names mapped to URLs. */
export const SalesforceInvocableActionList = Schema.Union([
    Schema.Array(SalesforceInvocableActionSummary),
    Schema.Struct({ actions: Schema.Array(SalesforceInvocableActionSummary) }),
    Schema.Record(Schema.String, Schema.String),
]);
export type SalesforceInvocableActionList = typeof SalesforceInvocableActionList.Type;

export const SalesforceInvocableActionResult = Schema.Struct({
    actionName: Schema.optional(Schema.String),
    isSuccess: Schema.Boolean,
    errors: Schema.optional(Schema.NullOr(Schema.Array(SalesforceIssue))),
    outputValues: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
});
export type SalesforceInvocableActionResult = typeof SalesforceInvocableActionResult.Type;

export interface SalesforceInvocableActionDescribeRequest {
    readonly kind: "flow" | "standard";
    readonly apiName: string;
}

/** The action summaries of a list, whichever form Salesforce answered in. */
export const actionSummaries = (
    list: SalesforceInvocableActionList
): ReadonlyArray<SalesforceInvocableActionSummary> =>
    Array.isArray(list)
        ? list
        : "actions" in list && Array.isArray(list.actions)
          ? (list.actions as ReadonlyArray<SalesforceInvocableActionSummary>)
          : Object.keys(list).map((name) => ({ name }));
