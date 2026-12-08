import { toHttpClient } from "@party-stack/connect";
import { SalesforceClient } from "@party-stack/salesforce-client";
import { Effect } from "effect";
import { HttpClient } from "effect/http";
import { makeSalesforceOntologyBackend } from "./adapter/makeSalesforceOntologyBackend.js";
import { makeSalesforceMetadataBackend as makeMetadataBackend } from "./meta/backend.js";
import { toBackendError } from "./salesforceErrors.js";
import type { SalesforceMetadataBackendOptions } from "./meta/backend.js";
import type { ConnectionEgress } from "@party-stack/connect";
import type { OntologyIR } from "@party-stack/ontology-spec";

export interface SalesforceConnectionClientOptions {
    instanceUrl: string;
    apiVersion: string;
    egress: ConnectionEgress;
}
/**
 * A Salesforce client whose requests go through a connection's egress, which authenticates
 * them. Its requests belong to the calling scope, like the egress itself.
 */
export const makeSalesforceConnectionClient = Effect.fnUntraced(function* (
    options: SalesforceConnectionClientOptions
) {
    const http = yield* toHttpClient(options.egress);
    return yield* SalesforceClient.make({
        instanceUrl: options.instanceUrl,
        apiVersion: options.apiVersion,
    }).pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.mapError(toBackendError("salesforce.connect"))
    );
});
export const makeSalesforceBackend = Effect.fnUntraced(function* (
    options: SalesforceConnectionClientOptions & { ir: OntologyIR; context: Record<string, unknown> }
) {
    return yield* makeSalesforceOntologyBackend({
        ir: options.ir,
        client: yield* makeSalesforceConnectionClient(options),
        context: options.context,
    });
});
export const makeSalesforceMetadataBackend = Effect.fnUntraced(function* (
    options: SalesforceConnectionClientOptions & Omit<SalesforceMetadataBackendOptions, "client">
) {
    return makeMetadataBackend({
        ...options,
        client: yield* makeSalesforceConnectionClient(options),
    });
});
