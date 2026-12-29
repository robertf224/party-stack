import { toHttpClient } from "@party-stack/connect";
import { SalesforceClient } from "@party-stack/salesforce-client";
import { Effect } from "effect";
import { HttpClient } from "effect/http";
import { makeSalesforceOntologyBackend } from "./adapter/makeSalesforceOntologyBackend.js";
import { makeSalesforceMetadataBackend as makeMetadataBackend } from "./meta/backend.js";
import { toBackendError } from "./salesforceErrors.js";
import type { SalesforceMetadataBackendOptions } from "./meta/backend.js";
import type { ConnectionEgress } from "@party-stack/connect";
import type { OpenedEgress } from "@party-stack/ontology-backend/owned";
import type { OntologyIR } from "@party-stack/ontology-spec";

export interface SalesforceConnectionClientOptions {
    instanceUrl: string;
    apiVersion: string;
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
    return yield* SalesforceClient.make({
        instanceUrl: options.instanceUrl,
        apiVersion: options.apiVersion,
    }).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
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
