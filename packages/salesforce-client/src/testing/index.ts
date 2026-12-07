import { Effect } from "effect";
import { ApiError, InvalidResponse, SalesforceError, TransportError } from "../SalesforceError.js";
import type { SalesforceClientService } from "../SalesforceClient.js";

const unstubbed = (name: string) =>
    Effect.die(new Error(`SalesforceClient.${name} is not stubbed in this test.`));

/**
 * A client for tests: the given members, and every other operation dying with a message that
 * names it.
 */
export const make = (members: Partial<SalesforceClientService> = {}): SalesforceClientService => ({
    instanceUrl: "https://example.my.salesforce.com",
    apiVersion: "61.0",
    request: () => unstubbed("request"),
    describeGlobal: unstubbed("describeGlobal"),
    describeSObject: () => unstubbed("describeSObject"),
    query: () => unstubbed("query"),
    queryMore: () => unstubbed("queryMore"),
    createRecord: () => unstubbed("createRecord"),
    updateRecord: () => unstubbed("updateRecord"),
    deleteRecord: () => unstubbed("deleteRecord"),
    listFlowActions: unstubbed("listFlowActions"),
    listStandardActions: unstubbed("listStandardActions"),
    describeFlowAction: () => unstubbed("describeFlowAction"),
    describeStandardAction: () => unstubbed("describeStandardAction"),
    describeInvocableActions: () => unstubbed("describeInvocableActions"),
    invokeFlowAction: () => unstubbed("invokeFlowAction"),
    invokeStandardAction: () => unstubbed("invokeStandardAction"),
    ...members,
});

/** The error the client fails with when Salesforce answers `status`, such as 400 with `REQUIRED_FIELD_MISSING`. */
export const apiError = (status: number, errorCode?: string, message = `Salesforce answered ${status}.`) =>
    new SalesforceError({ operation: "test", reason: new ApiError({ status, errorCode, message }) });

/** The error the client fails with when a request gets no response. */
export const transportError = (message = "The connection was lost.", cause?: unknown) =>
    new SalesforceError({ operation: "test", reason: new TransportError({ message, cause }) });

/** The error the client fails with when Salesforce answers with an unexpected shape. */
export const invalidResponse = (message = "Salesforce returned an unexpected response.") =>
    new SalesforceError({ operation: "test", reason: new InvalidResponse({ message }) });
