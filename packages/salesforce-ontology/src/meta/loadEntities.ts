import {
    SalesforceErrorReasons,
    type SalesforceClientService,
    type SalesforceError,
    type SalesforceInvocableActionDescribeRequest,
    type SalesforceInvocableActionDescribe,
} from "@party-stack/salesforce-client";
import { Effect } from "effect";

const ifVisible = <A>(read: Effect.Effect<A, SalesforceError>) =>
    Effect.catch(read, (error) =>
        SalesforceErrorReasons.isMissingDescription(error) ? Effect.succeed(undefined) : Effect.fail(error)
    );

/** A missing or hidden type can disappear between listing and describing. */
export const describeSObjects = (client: SalesforceClientService, names: readonly string[]) =>
    Effect.forEach([...new Set(names)], (name) => ifVisible(client.describeSObject(name)), {
        concurrency: "unbounded",
    }).pipe(Effect.map((describes) => describes.filter((describe) => describe !== undefined)));

/** Some orgs disable the Composite endpoint. Only then try single requests.
 * Retrying a failed or rate-limited batch individually amplifies an outage. */
export const describeActions = (
    client: SalesforceClientService,
    actions: readonly SalesforceInvocableActionDescribeRequest[]
): Effect.Effect<readonly (SalesforceInvocableActionDescribe | undefined)[], SalesforceError> => {
    if (!actions.length) return Effect.succeed([]);
    return client.describeInvocableActions(actions).pipe(
        Effect.catch((error) => {
            const { reason } = error;
            if (
                reason._tag !== "ApiError" ||
                !(
                    reason.status === 404 ||
                    reason.status === 405 ||
                    reason.status === 501 ||
                    (reason.status === 403 && reason.errorCode === "API_DISABLED_FOR_ORG")
                )
            )
                return Effect.fail(error);
            return Effect.forEach(
                actions,
                ({ kind, apiName }) =>
                    ifVisible(
                        kind === "flow"
                            ? client.describeFlowAction(apiName)
                            : client.describeStandardAction(apiName)
                    ),
                { concurrency: "unbounded" }
            );
        })
    );
};
