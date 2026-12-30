import { BackendError } from "@party-stack/ontology-backend";
import { actionSummaries } from "@party-stack/salesforce-client";
import { Effect } from "effect";
import { classifySalesforceStandardAction } from "../standardActions.js";
import { salesforceCrudActionTypeId, salesforceCrudActionTypeName } from "../utils/ids.js";
import {
    convertSalesforceMetaActionType,
    convertSalesforceMetaStandardActionType,
} from "./convertMetaActionType.js";
import { matchesMetaNameQuery } from "./convertMetaLoadSubsetOptions.js";
import { describeActions } from "./loadEntities.js";
import { synthesizeSalesforceCrudActionTypes } from "./synthesizeCrudActionTypes.js";
import type { SalesforceCrudActionTypeSelection } from "../crud.js";
import type { MetaNameQuery } from "./convertMetaLoadSubsetOptions.js";
import type { ActionType as MetaActionType } from "@party-stack/ontology-spec/meta";
import type { Query } from "@party-stack/ontology-storage";
import type {
    SalesforceClientService,
    SalesforceError,
    SalesforceInvocableActionDescribe,
    SalesforceSObjectDescribe,
} from "@party-stack/salesforce-client";

export interface ActionTypeLoadOptions {
    client: SalesforceClientService;
    flowActionTypeNames?: string[];
    standardActionTypeNames?: string[];
    crudActionTypes?: readonly SalesforceCrudActionTypeSelection[];
}

export const loadSalesforceActionTypes = Effect.fnUntraced(function* (
    opts: ActionTypeLoadOptions,
    query: MetaNameQuery = { type: "list" },
    window?: Pick<Query, "offset" | "limit">
): Effect.fn.Return<MetaActionType[], SalesforceError | BackendError> {
    const requestedNames = query.type === "getBatch" ? new Set(query.names) : undefined;
    const configuredCrudNames = new Set(
        (opts.crudActionTypes ?? []).flatMap((selection) =>
            selection.operations.map((operation) =>
                salesforceCrudActionTypeName(operation, selection.objectType)
            )
        )
    );
    const [flowSummaries, standardSummaries] = yield* Effect.all(
        [
            opts.flowActionTypeNames || requestedNames
                ? Effect.succeed(undefined)
                : Effect.map(opts.client.listFlowActions, actionSummaries),
            opts.standardActionTypeNames || requestedNames
                ? Effect.succeed(undefined)
                : Effect.map(opts.client.listStandardActions, actionSummaries),
        ],
        { concurrency: "unbounded" }
    );
    const candidates: Array<{
        kind: "flow" | "standard";
        name: string;
        displayName: string;
    }> = [
        ...(
            opts.flowActionTypeNames ??
            (requestedNames
                ? [...requestedNames].filter((name) => !configuredCrudNames.has(name))
                : (flowSummaries?.map((summary) => summary.name) ?? []))
        ).map((name) => ({
            kind: "flow" as const,
            name,
            displayName: flowSummaries?.find((summary) => summary.name === name)?.label ?? name,
        })),
        ...(
            opts.standardActionTypeNames ??
            (requestedNames
                ? [...requestedNames].filter((name) => !configuredCrudNames.has(name))
                : (standardSummaries
                      ?.filter((summary) => classifySalesforceStandardAction(summary.name) === "action")
                      .map((summary) => summary.name) ?? []))
        ).map((name) => ({
            kind: "standard" as const,
            name,
            displayName: standardSummaries?.find((summary) => summary.name === name)?.label ?? name,
        })),
    ];
    const matchingCandidates =
        query.type === "search"
            ? candidates.filter((candidate) => matchesMetaNameQuery(query, candidate))
            : candidates;
    matchingCandidates.sort((left, right) => left.name.localeCompare(right.name));
    const offset = Math.max(0, Math.trunc(window?.offset ?? 0));
    const limit = window?.limit;
    const selectedCandidates = requestedNames
        ? matchingCandidates
        : matchingCandidates.slice(
              offset,
              limit === undefined ? undefined : offset + Math.max(0, Math.trunc(limit))
          );
    const names = selectedCandidates
        .filter((candidate) => candidate.kind === "flow")
        .map((candidate) => candidate.name);
    const standardNames = selectedCandidates
        .filter((candidate) => candidate.kind === "standard")
        .map((candidate) => candidate.name);
    const combined = yield* describeActions(opts.client, [
        ...names.map((apiName) => ({ kind: "flow" as const, apiName })),
        ...standardNames.map((apiName) => ({ kind: "standard" as const, apiName })),
    ]);
    const describes = combined.slice(0, names.length);
    const rawStandardDescribes = combined.slice(names.length);
    const standardDescribes = rawStandardDescribes.filter(
        (describe): describe is SalesforceInvocableActionDescribe =>
            Boolean(describe) &&
            (opts.standardActionTypeNames !== undefined ||
                classifySalesforceStandardAction(describe!.name) === "action")
    );
    const flowDescribes = describes.filter((describe): describe is SalesforceInvocableActionDescribe =>
        Boolean(describe)
    );
    const sObjectNames = new Set((opts.crudActionTypes ?? []).map((selection) => selection.objectType));
    for (const describe of [...flowDescribes, ...standardDescribes]) {
        for (const input of describe.inputs ?? []) {
            const sObjectType = input.sobjectType ?? input.sObjectType;
            if (input.type?.toLowerCase() === "sobject" && sObjectType) {
                sObjectNames.add(sObjectType);
            }
        }
    }
    const sObjectDescribes = new Map<string, SalesforceSObjectDescribe>(
        yield* Effect.forEach(
            [...sObjectNames],
            (name) => Effect.map(opts.client.describeSObject(name), (describe) => [name, describe] as const),
            { concurrency: "unbounded" }
        )
    );
    const flowActions = flowDescribes.map((describe) =>
        convertSalesforceMetaActionType(describe, sObjectDescribes)
    );
    const standardActions = standardDescribes.map((describe) =>
        convertSalesforceMetaStandardActionType(describe, sObjectDescribes)
    );
    const crudActions = (opts.crudActionTypes ?? []).flatMap((selection) => {
        const describe = sObjectDescribes.get(selection.objectType);
        return describe
            ? synthesizeSalesforceCrudActionTypes(describe).filter(
                  (action) =>
                      (!requestedNames || requestedNames.has(action.name)) &&
                      matchesMetaNameQuery(query, action) &&
                      selection.operations.some(
                          (operation) =>
                              action.id === salesforceCrudActionTypeId(operation, selection.objectType)
                      )
              )
            : [];
    });
    const actions = new Map([...flowActions, ...standardActions].map((action) => [action.name, action]));
    for (const action of crudActions) {
        if (actions.has(action.name))
            return yield* new BackendError({
                operation: "metadata.load",
                kind: "InvalidConfiguration",
                retryable: false,
                message: `Multiple Salesforce actions use ontology name "${action.name}".`,
            });
        actions.set(action.name, action);
    }
    return [...actions.values()];
});
