import { BackendError, classifyBackendFailure } from "@party-stack/ontology-backend";
import { Effect, Redacted, Schema } from "effect";
import { getSalesforceActionMetadata } from "../actionMetadata.js";
import { toBackendError } from "../salesforceErrors.js";
import { makeSalesforceBackend } from "./backend.js";
import { createSalesforceCodec } from "./salesforceCodec.js";
import type { ActionReceipt } from "@party-stack/ontology-backend";
import type { OntologyIR } from "@party-stack/ontology-spec";
import type { SalesforceClientService } from "@party-stack/salesforce-client";
import type { SalesforceError } from "@party-stack/salesforce-client";

const ProviderIssue = Schema.Struct({
    statusCode: Schema.optional(Schema.String),
    message: Schema.optional(Schema.String),
    fields: Schema.optional(Schema.Array(Schema.String)),
});
const SaveResult = Schema.Struct({
    success: Schema.Boolean,
    id: Schema.optional(Schema.String),
    errors: Schema.Array(ProviderIssue),
});
const InvocableResults = Schema.Array(
    Schema.Struct({
        isSuccess: Schema.Boolean,
        errors: Schema.optional(Schema.NullOr(Schema.Array(ProviderIssue))),
        outputValues: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
    })
);
const rejected = (operation: string, kind: BackendError["kind"], message: string) =>
    new BackendError({ operation, kind, message, retryable: false, actionOutcome: "not-committed" });
const invalidResponse = (operation: string, cause?: unknown) =>
    new BackendError({
        operation,
        kind: "InvalidResponse",
        message: "Salesforce returned an invalid response.",
        retryable: false,
        actionOutcome: "unknown",
        cause: Redacted.make(cause),
    });
const response = <A>(schema: Schema.Decoder<A>, value: unknown, operation: string) =>
    Schema.decodeUnknownEffect(schema)(value).pipe(
        Effect.mapError((cause) => invalidResponse(operation, cause))
    );
function providerRejection(operation: string, errors: readonly (typeof ProviderIssue.Type)[]): BackendError {
    const classified = classifyBackendFailure(operation, { errorCode: errors[0]?.statusCode });
    const kind = classified.kind === "Unavailable" ? "ValidationFailed" : classified.kind;
    return new BackendError({
        operation,
        kind,
        message: kind === "ValidationFailed" ? "Submission failed validation." : classified.message,
        retryable: kind === "RateLimited",
        actionOutcome: "not-committed",
        issues:
            kind === "ValidationFailed"
                ? errors.flatMap((error) =>
                      error.message
                          ? [
                                {
                                    message: error.message,
                                    category: "custom" as const,
                                    source: "submission" as const,
                                    messageSource: "configured" as const,
                                },
                            ]
                          : []
                  )
                : undefined,
        cause: Redacted.make(errors),
    });
}
const assertSaveSucceeded = Effect.fnUntraced(function* (value: unknown) {
    const result = yield* response(SaveResult, value, "salesforce.applyAction");
    if (!result.success) return yield* providerRejection("salesforce.applyAction", result.errors);
    return result;
});
const invocableResult = Effect.fnUntraced(function* (value: unknown, operation: string) {
    const results = yield* response(InvocableResults, value, operation);
    if (results.length !== 1) return yield* invalidResponse(operation);
    const result = results[0]!;
    if (!result.isSuccess) return yield* providerRejection(operation, result.errors ?? []);
    return result;
});

export const makeSalesforceOntologyBackend = Effect.fn("Salesforce.makeBackend")(function* (opts: {
    client: SalesforceClientService;
    requestBudget?: import("@party-stack/ontology-backend").RequestBudget;
    ir: OntologyIR;
    context?: Record<string, unknown>;
}) {
    const context = opts.context ?? {};
    const codec = yield* Effect.try({
        try: () => createSalesforceCodec(opts.ir),
        catch: (cause) =>
            new BackendError({
                operation: "salesforce.open",
                kind: "InvalidConfiguration",
                retryable: false,
                message: "Invalid Salesforce definition.",
                cause: Redacted.make(cause),
            }),
    });
    const encodeInvocableParameter = (
        type: Parameters<typeof codec.encodeValue>[0],
        value: unknown
    ): unknown => {
        if (type.kind === "optional") {
            return encodeInvocableParameter(type.value.type, value);
        }
        if (type.kind === "list" && Array.isArray(value)) {
            return value.map((entry) => codec.encodeValue(type.value.elementType, entry));
        }
        return codec.encodeValue(type, value);
    };

    const client = opts.client;
    const call = <A>(operation: string, effect: Effect.Effect<A, SalesforceError>) =>
        Effect.mapError(effect, toBackendError(operation));

    const submitAction = Effect.fn("Salesforce.submitAction")(function* (
        name: string,
        parameters: Record<string, unknown>
    ): Effect.fn.Return<Pick<ActionReceipt, "affected" | "affectedComplete">, BackendError> {
        const actionType = opts.ir.actionTypes.find((candidate) => candidate.name === name);
        if (!actionType)
            return yield* rejected(
                "salesforce.applyAction",
                "InvalidRequest",
                `Unknown Salesforce action type "${name}".`
            );

        const parameterTypes = new Map(
            actionType.parameters.map((parameter) => [parameter.name, parameter.type])
        );
        const requestParameters = yield* Effect.try({
            try: () => {
                const encoded: Record<string, unknown> = {};
                for (const [parameterName, value] of Object.entries(parameters)) {
                    if (value === undefined) continue;
                    const parameterType = parameterTypes.get(parameterName);
                    encoded[parameterName] = parameterType
                        ? encodeInvocableParameter(parameterType, value)
                        : value;
                }
                return encoded;
            },
            catch: (cause) =>
                new BackendError({
                    operation: "salesforce.applyAction",
                    kind: "InvalidRequest",
                    retryable: false,
                    actionOutcome: "not-committed",
                    message: "Invalid action parameters.",
                    cause: Redacted.make(cause),
                }),
        });

        const metadata = getSalesforceActionMetadata(actionType);
        if (!metadata)
            return yield* rejected(
                "salesforce.applyAction",
                "InvalidConfiguration",
                `Salesforce action type "${name}" is missing Salesforce metadata.`
            );
        if (metadata.kind === "crud") {
            if (metadata.operation === "create") {
                const result = yield* assertSaveSucceeded(
                    yield* call(
                        "salesforce.applyAction",
                        client.createRecord(metadata.objectType, requestParameters)
                    )
                );
                return {
                    affected: [
                        { objectType: metadata.objectType, ...(result.id ? { keys: [result.id] } : {}) },
                    ],
                    affectedComplete: false,
                };
            }
            const recordId = requestParameters.recordId;
            if (typeof recordId !== "string" || recordId.length === 0)
                return yield* rejected(
                    "salesforce.applyAction",
                    "InvalidRequest",
                    `Salesforce ${metadata.operation} action requires recordId.`
                );
            if (metadata.operation === "update") {
                const fields = Object.fromEntries(
                    Object.entries(requestParameters).filter(
                        ([parameterName]) => parameterName !== "recordId"
                    )
                );
                yield* assertSaveSucceeded(
                    yield* call(
                        "salesforce.applyAction",
                        client.updateRecord(metadata.objectType, recordId, fields)
                    )
                );
                return {
                    affected: [{ objectType: metadata.objectType, keys: [recordId] }],
                    affectedComplete: false,
                };
            }
            yield* assertSaveSucceeded(
                yield* call("salesforce.applyAction", client.deleteRecord(metadata.objectType, recordId))
            );
            return {
                affected: [{ objectType: metadata.objectType, keys: [recordId] }],
                affectedComplete: false,
            };
        }

        const results = yield* call(
            "salesforce.applyAction",
            metadata.kind === "standard"
                ? client.invokeStandardAction(metadata.apiName, [requestParameters])
                : client.invokeFlowAction(metadata.apiName, [requestParameters])
        );
        yield* invocableResult(results, "salesforce.applyAction");

        // Flows and standard actions can modify records outside their inputs.
        return { affected: opts.ir.objectTypes.map((type) => ({ objectType: type.name })) };
    });

    const runFunction = Effect.fn("Salesforce.runFunction")(function* (
        name: string,
        parameters: Record<string, unknown>
    ): Effect.fn.Return<unknown, BackendError> {
        const fn = opts.ir.functions.find((candidate) => candidate.name === name);
        if (!fn)
            return yield* rejected(
                "salesforce.function",
                "InvalidRequest",
                `Unknown Salesforce function "${name}".`
            );
        const parameterTypes = new Map(fn.parameters.map((parameter) => [parameter.name, parameter.type]));
        const requestParameters: Record<string, unknown> = {};
        for (const [parameterName, value] of Object.entries(parameters)) {
            if (value === undefined) continue;
            const parameterType = parameterTypes.get(parameterName);
            requestParameters[parameterName] = parameterType
                ? encodeInvocableParameter(parameterType, value)
                : value;
        }
        const results = yield* call(
            "salesforce.executeFunction",
            client.invokeStandardAction(name, [requestParameters])
        );
        const result = yield* invocableResult(results, "salesforce.function");
        return yield* Effect.try({
            try: () => codec.decodeValue(fn.returnType, result.outputValues ?? {}),
            catch: (cause) => invalidResponse("salesforce.executeFunction", cause),
        });
    });

    return makeSalesforceBackend({
        client: opts.client,
        requestBudget: opts.requestBudget,
        context,
        ir: opts.ir,
        decodeObject: (objectType, object) => codec.decodeObject(objectType, object),
        submitAction,
        runFunction,
    });
});
