import { objectExecutor, objectRead, makeOntologyBackend, BackendError } from "@party-stack/ontology-backend";
import { compileObjectSubset, objectSubset } from "@party-stack/ontology-backend/subset";
import { QuerySchema } from "@party-stack/ontology-storage";
import { fieldValues } from "@party-stack/ontology-storage/tables";
import { Effect, Schema, Redacted } from "effect";
import { searchSalesforceObjects } from "./salesforceObjectSearch.js";
import { quoteSoqlIdentifier, serializeSoqlLiteral } from "./soql.js";
import type { ActionRequest, ActionReceipt, OntologyBackendService } from "@party-stack/ontology-backend";
import type { OntologyIR } from "@party-stack/ontology-spec";
import type { SalesforceClientService } from "@party-stack/salesforce-client";

const KeySchema = Schema.Union([Schema.String, Schema.Finite]);

/** Native protocol binding. It never acquires private TanStack collections. */
export function makeSalesforceBackend(options: {
    readonly client: SalesforceClientService;
    readonly requestBudget?: import("@party-stack/ontology-backend").RequestBudget;
    readonly ir: OntologyIR;
    readonly context?: Record<string, unknown>;
    readonly decodeObject: (objectType: string, object: Record<string, unknown>) => Record<string, unknown>;
    readonly submitAction: (
        name: string,
        parameters: Record<string, unknown>
    ) => Effect.Effect<Pick<ActionReceipt, "affected" | "affectedComplete">, BackendError>;
    readonly runFunction: (
        name: string,
        parameters: Record<string, unknown>
    ) => Effect.Effect<unknown, BackendError>;
}): OntologyBackendService {
    return makeOntologyBackend({
        ir: options.ir,
        requestBudget: options.requestBudget,
        context: options.context,
        name: "salesforce",
        sourceId: `salesforce:${options.client.instanceUrl}`,
        supports: (document) => {
            const request = objectRead(document)?.subset;
            return {
                execute:
                    !request || request.page || request.orderBy?.length
                        ? "unsupported"
                        : request.where
                          ? "inexact"
                          : "exact",
                watch: "unsupported",
            };
        },
        execute: objectExecutor(
            Effect.fn("salesforce.scan")(function* (
                request: import("@party-stack/ontology-spec/query/ir").ObjectSubset,
                select?: readonly string[]
            ) {
                const subset = yield* compileObjectSubset(options.ir, request, options.context);
                yield* Effect.annotateCurrentSpan("objectType", subset.objectType);
                yield* Schema.decodeUnknownEffect(QuerySchema)(subset.query ?? {}).pipe(
                    Effect.mapError(
                        (cause) =>
                            new BackendError({
                                operation: "salesforce.loadSubset",
                                kind: "InvalidRequest",
                                message: "Invalid subset query.",
                                retryable: false,
                                cause: Redacted.make(cause),
                            })
                    )
                );
                const definition = options.ir.objectTypes.find((type) => type.name === subset.objectType);
                if (!definition)
                    return yield* new BackendError({
                        operation: "salesforce.loadSubset",
                        kind: "InvalidRequest",
                        message: "Unknown Salesforce object type.",
                        retryable: false,
                    });
                const predicate = subset.query?.where;
                const candidates = fieldValues(predicate, [definition.primaryKey]);
                const keys = candidates?.every(Schema.is(KeySchema))
                    ? (candidates as readonly (string | number)[])
                    : undefined;
                const values = yield* searchSalesforceObjects(
                    options.client,
                    subset.objectType,
                    [
                        ...new Set([
                            definition.primaryKey,
                            ...(select ?? definition.properties.map((p) => p.name)),
                        ]),
                    ],
                    {
                        where: keys
                            ? {
                                  alwaysFalse: keys.length === 0,
                                  clause: `${quoteSoqlIdentifier(definition.primaryKey)} IN (${[
                                      ...new Set(keys),
                                  ]
                                      .map(serializeSoqlLiteral)
                                      .join(", ")})`,
                              }
                            : undefined,
                    },
                    (value) => options.decodeObject(subset.objectType, value)
                );
                const rows = yield* Effect.forEach(values, (value) =>
                    Schema.decodeUnknownEffect(KeySchema)(value[definition.primaryKey]).pipe(
                        Effect.map((key) => ({ key, value })),
                        Effect.mapError(
                            (cause) =>
                                new BackendError({
                                    operation: "salesforce.loadSubset",
                                    kind: "InvalidResponse",
                                    message: "Salesforce returned an invalid row identity.",
                                    retryable: false,
                                    cause: Redacted.make(cause),
                                })
                        )
                    )
                );
                // Only primary-key predicates are pushed down. The shared engine
                // evaluates residual conditions and windows over this completed region.
                return {
                    rows,
                    fulfilledSubset: objectSubset(subset.objectType, { where: subset.query?.where }),
                    fetchedRows: values.length,
                    complete: true,
                };
            })
        ),
        action: (name) => ({
            supportsIdempotency: false,
            apply: Effect.fn("Salesforce.applyAction")(function* (invocation: Omit<ActionRequest, "name">) {
                if (invocation.attachmentUploads?.length)
                    return yield* new BackendError({
                        operation: "salesforce.applyAction",
                        kind: "NotImplemented",
                        message: "Salesforce attachment uploads are not supported.",
                        retryable: false,
                    });
                const targets = yield* options.submitAction(name, invocation.parameters);
                return {
                    operationId: invocation.id,
                    outcome: "committed",
                    ...targets,
                } satisfies ActionReceipt;
            }),
        }),
        executeFunction: Effect.fn("Salesforce.executeFunction")(function* (
            name: string,
            parameters: Record<string, unknown>
        ) {
            return yield* options.runFunction(name, parameters);
        }),
        // The client's CDC API cannot yet report stream health/reconnect gaps.
        // Callers can configure Replica polling; this binding does not enable it automatically.
    });
}
