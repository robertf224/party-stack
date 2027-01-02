import { toHttpClient } from "@party-stack/connect";
import { requestBudget } from "@party-stack/ontology-backend";
import { SalesforceClient } from "@party-stack/salesforce-client";
import { Effect } from "effect";
import { HttpClient } from "effect/http";
import { makeSalesforceOntologyBackend } from "./adapter/makeSalesforceOntologyBackend.js";
import { makeSalesforceMetadataBackend as makeMetadataBackend } from "./meta/backend.js";
import { toBackendError } from "./salesforceErrors.js";
import type { SalesforceMetadataBackendOptions } from "./meta/backend.js";
import type { ConnectionEgress } from "@party-stack/connect";
import type { DefinitionSelection } from "@party-stack/ontology-backend/meta";
import type { OpenedEgress } from "@party-stack/ontology-backend/owned";
import type { OntologyIR } from "@party-stack/ontology-spec";

export interface SalesforceConnectionClientOptions {
    instanceUrl: string;
    apiVersion: string;
    /** Finite operations and concurrent HTTP requests, including describe fan-out. Defaults to six. */
    maxConcurrentRequests?: number;
    /** A device connection or a hosted grant opened in the form's authenticated view. */
    egress: ConnectionEgress | OpenedEgress;
}
/** A Salesforce client whose requests go through a connection's egress, which authenticates them. */
export const makeSalesforceConnectionClient = Effect.fnUntraced(function* (
    options: SalesforceConnectionClientOptions
) {
    const client =
        "webSocket" in options.egress
            ? toHttpClient({ origin: options.instanceUrl.trim().replace(/\/+$/, ""), client: options.egress })
            : toHttpClient(options.egress);
    // A single metadata read can fan out into one describe per sObject.
    // Bound those at the HTTP boundary too. This pool is independent of
    // admission to avoid waiting for a slot owned by the enclosing query.
    const bounded = HttpClient.transformResponse(client, requestBudget(options.maxConcurrentRequests).run);
    return yield* SalesforceClient.make({
        instanceUrl: options.instanceUrl,
        apiVersion: options.apiVersion,
    }).pipe(
        Effect.provideService(HttpClient.HttpClient, bounded),
        Effect.mapError(toBackendError("salesforce.connect"))
    );
});
export const makeSalesforceBackend = Effect.fnUntraced(function* (
    options: SalesforceConnectionClientOptions & { ir: OntologyIR; context: Record<string, unknown> }
) {
    return yield* makeSalesforceOntologyBackend({
        ir: options.ir,
        client: yield* makeSalesforceConnectionClient(options),
        requestBudget: requestBudget(options.maxConcurrentRequests),
        context: options.context,
    });
});
export const makeSalesforceMetadataBackend = Effect.fnUntraced(function* (
    options: SalesforceConnectionClientOptions & Omit<SalesforceMetadataBackendOptions, "client">
) {
    return makeMetadataBackend({
        ...options,
        client: yield* makeSalesforceConnectionClient(options),
        requestBudget: requestBudget(options.maxConcurrentRequests),
    });
});

export interface SalesforceAdapterOptions
    extends
        SalesforceConnectionClientOptions,
        Omit<SalesforceMetadataBackendOptions, "client" | "objectTypeNames"> {
    readonly context: Record<string, unknown>;
    /** Limit discovery to the contract the consumer needs. */
    readonly select?: DefinitionSelection;
}

/** One connection per active identity. The same dynamic definition and
 * backend factory work in a host, in a packaged adapter and on a replica. */
export const makeSalesforceAdapter = Effect.fn("Salesforce.adapter")(function* (
    options: SalesforceAdapterOptions
) {
    const client = yield* makeSalesforceConnectionClient(options);
    const shared = requestBudget(options.maxConcurrentRequests);
    const {
        context,
        select,
        crudActionTypes,
        flowActionTypeNames,
        standardActionTypeNames,
        standardFunctionNames,
    } = options;
    const meta = makeMetadataBackend({
        client,
        requestBudget: shared,
        objectTypeNames: select?.objectTypeNames,
        crudActionTypes,
        flowActionTypeNames,
        standardActionTypeNames,
        standardFunctionNames,
    });
    return {
        definition: { kind: "dynamic" as const, meta, select },
        context,
        backend: (ir: OntologyIR) =>
            makeSalesforceOntologyBackend({ client, ir, context, requestBudget: shared }),
    };
});
