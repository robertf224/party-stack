import { actionSummaries } from "@party-stack/salesforce-client";
import { Effect } from "effect";
import { classifySalesforceStandardAction } from "../standardActions.js";
import { convertSalesforceMetaStandardFunction } from "./convertMetaFunction.js";
import { matchesMetaNameQuery } from "./convertMetaLoadSubsetOptions.js";
import type { MetaNameQuery } from "./convertMetaLoadSubsetOptions.js";
import type { Function as MetaFunction } from "@party-stack/ontology-spec/meta";
import type { Query } from "@party-stack/ontology-storage";
import type {
    SalesforceClientService,
    SalesforceError,
    SalesforceInvocableActionDescribe,
    SalesforceInvocableActionSummary,
    SalesforceSObjectDescribe,
} from "@party-stack/salesforce-client";

/** Describe standard actions in Composite Batch requests, or one at a time where Composite isn't available. */
const describeStandardActions = (
    client: SalesforceClientService,
    names: readonly string[]
): Effect.Effect<ReadonlyArray<SalesforceInvocableActionDescribe | undefined>> =>
    names.length === 0
        ? Effect.succeed([])
        : client
              .describeInvocableActions(names.map((apiName) => ({ kind: "standard" as const, apiName })))
              .pipe(
                  Effect.catch(() =>
                      Effect.forEach(
                          names,
                          (name) =>
                              client.describeStandardAction(name).pipe(Effect.orElseSucceed(() => undefined)),
                          { concurrency: "unbounded" }
                      )
                  )
              );

export const loadSalesforceFunctions = Effect.fnUntraced(function* (
    opts: { client: SalesforceClientService; standardFunctionNames?: string[] },
    query: MetaNameQuery = { type: "list" },
    window?: Pick<Query, "offset" | "limit">
): Effect.fn.Return<MetaFunction[], SalesforceError> {
    let summaries: ReadonlyArray<SalesforceInvocableActionSummary> | undefined;
    if (query.type !== "getBatch" && !opts.standardFunctionNames)
        summaries = actionSummaries(yield* opts.client.listStandardActions);
    const requestedNames = query.type === "getBatch" ? new Set(query.names) : undefined;
    const candidates = (
        opts.standardFunctionNames ??
        (requestedNames ? [...requestedNames] : (summaries?.map((summary) => summary.name) ?? []))
    )
        .filter(
            (name) =>
                (!requestedNames || requestedNames.has(name)) &&
                (opts.standardFunctionNames !== undefined ||
                    classifySalesforceStandardAction(name) === "executeFunction")
        )
        .map((name) => ({
            name,
            displayName: summaries?.find((summary) => summary.name === name)?.label ?? name,
        }))
        .filter((candidate) => matchesMetaNameQuery(query, candidate));
    const offset = Math.max(0, Math.trunc(window?.offset ?? 0));
    const limit = window?.limit;
    const names = (
        requestedNames
            ? candidates
            : candidates.slice(
                  offset,
                  limit === undefined ? undefined : offset + Math.max(0, Math.trunc(limit))
              )
    ).map((candidate) => candidate.name);
    const describes = (yield* describeStandardActions(opts.client, names)).filter(
        (describe): describe is SalesforceInvocableActionDescribe => Boolean(describe)
    );
    const sObjectNames = new Set<string>();
    for (const describe of describes) {
        for (const parameter of [...(describe.inputs ?? []), ...(describe.outputs ?? [])]) {
            const name = parameter.sobjectType ?? parameter.sObjectType;
            if (name) sObjectNames.add(name);
        }
    }
    const sObjectDescribes = new Map<string, SalesforceSObjectDescribe>(
        yield* Effect.forEach(
            [...sObjectNames],
            (name) => Effect.map(opts.client.describeSObject(name), (describe) => [name, describe] as const),
            { concurrency: "unbounded" }
        )
    );
    return describes.map((describe) => convertSalesforceMetaStandardFunction(describe, sObjectDescribes));
});
