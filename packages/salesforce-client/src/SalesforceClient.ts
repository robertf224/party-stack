import { Context, Effect, Layer, Redacted, Schema } from "effect";
import { HttpClient, HttpClientRequest, type HttpClientError } from "effect/http";
import * as Reasons from "./SalesforceError.js";
import { SalesforceError } from "./SalesforceError.js";
import {
    SalesforceGlobalDescribe,
    SalesforceInvocableActionDescribe,
    type SalesforceInvocableActionDescribeRequest,
    SalesforceInvocableActionList,
    SalesforceInvocableActionResult,
    SalesforceQueryResult,
    SalesforceSaveResult,
    SalesforceSObjectDescribe,
} from "./schemas.js";

export interface Options {
    /** The org's My Domain URL, such as `https://example.my.salesforce.com`. */
    readonly instanceUrl: string;
    /** The REST API version, such as `61.0` or `v61.0`. */
    readonly apiVersion: string;
    /**
     * The bearer token to send with each request. Leave it out when the `HttpClient` authenticates
     * requests itself, as a connection's egress does.
     */
    readonly accessToken?: Effect.Effect<string | Redacted.Redacted<string>, SalesforceError>;
}

export interface RequestOptions {
    readonly method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
    /** A JSON body. */
    readonly body?: unknown;
    readonly urlParams?: Readonly<Record<string, string | undefined>>;
}

/** The Salesforce REST API of one org. */
export interface SalesforceClientService {
    readonly instanceUrl: string;
    readonly apiVersion: string;
    /** A request to any REST path, its JSON response decoded with `schema`. */
    readonly request: <S extends Schema.Decoder<unknown>>(
        operation: string,
        schema: S,
        path: string,
        options?: RequestOptions
    ) => Effect.Effect<S["Type"], SalesforceError>;
    readonly describeGlobal: Effect.Effect<SalesforceGlobalDescribe, SalesforceError>;
    readonly describeSObject: (
        sObjectName: string
    ) => Effect.Effect<SalesforceSObjectDescribe, SalesforceError>;
    /** The first page of a SOQL query. Continue with `queryMore` while `done` is false. */
    readonly query: (soql: string) => Effect.Effect<SalesforceQueryResult, SalesforceError>;
    readonly queryMore: (nextRecordsUrl: string) => Effect.Effect<SalesforceQueryResult, SalesforceError>;
    readonly createRecord: (
        sObjectName: string,
        fields: Readonly<Record<string, unknown>>
    ) => Effect.Effect<SalesforceSaveResult, SalesforceError>;
    readonly updateRecord: (
        sObjectName: string,
        id: string,
        fields: Readonly<Record<string, unknown>>
    ) => Effect.Effect<SalesforceSaveResult, SalesforceError>;
    readonly deleteRecord: (
        sObjectName: string,
        id: string
    ) => Effect.Effect<SalesforceSaveResult, SalesforceError>;
    readonly listFlowActions: Effect.Effect<SalesforceInvocableActionList, SalesforceError>;
    readonly listStandardActions: Effect.Effect<SalesforceInvocableActionList, SalesforceError>;
    readonly describeFlowAction: (
        apiName: string
    ) => Effect.Effect<SalesforceInvocableActionDescribe, SalesforceError>;
    readonly describeStandardAction: (
        apiName: string
    ) => Effect.Effect<SalesforceInvocableActionDescribe, SalesforceError>;
    /**
     * Describe actions in Composite Batch requests of up to 25. A missing or hidden
     * action is `undefined`. A failed batch or incomplete response fails discovery.
     */
    readonly describeInvocableActions: (
        actions: ReadonlyArray<SalesforceInvocableActionDescribeRequest>
    ) => Effect.Effect<ReadonlyArray<SalesforceInvocableActionDescribe | undefined>, SalesforceError>;
    readonly invokeFlowAction: (
        apiName: string,
        inputs: ReadonlyArray<Readonly<Record<string, unknown>>>
    ) => Effect.Effect<ReadonlyArray<SalesforceInvocableActionResult>, SalesforceError>;
    readonly invokeStandardAction: (
        apiName: string,
        inputs: ReadonlyArray<Readonly<Record<string, unknown>>>
    ) => Effect.Effect<ReadonlyArray<SalesforceInvocableActionResult>, SalesforceError>;
}

/** The Salesforce REST API, over the `HttpClient` in context. */
export class SalesforceClient extends Context.Service<SalesforceClient, SalesforceClientService>()(
    "@party-stack/salesforce-client/SalesforceClient"
) {
    /** Build the client over the `HttpClient` in context. */
    static readonly make = (
        options: Options
    ): Effect.Effect<SalesforceClientService, SalesforceError, HttpClient.HttpClient> => make(options);

    static readonly layer = (
        options: Options
    ): Layer.Layer<SalesforceClient, SalesforceError, HttpClient.HttpClient> =>
        Layer.effect(SalesforceClient, make(options));
}

const COMPOSITE_REQUEST_LIMIT = 25;

const CompositeBatchResponse = Schema.Struct({
    results: Schema.Array(Schema.Struct({ statusCode: Schema.Int, result: Schema.Unknown })),
});

const ErrorBody = Schema.Array(
    Schema.Struct({ message: Schema.optional(Schema.String), errorCode: Schema.optional(Schema.String) })
);
const decodeErrorBody = Schema.decodeUnknownOption(ErrorBody);

const failure = (operation: string, reason: Reasons.SalesforceErrorReason) =>
    new SalesforceError({ operation, reason });

const apiFailure = (operation: string, status: number, details: unknown) => {
    const first = decodeErrorBody(details);
    const issue = first._tag === "Some" ? first.value[0] : undefined;
    return failure(
        operation,
        new Reasons.ApiError({
            status,
            errorCode: issue?.errorCode,
            message: issue?.message ?? "Salesforce request failed with status " + status + ".",
            details,
        })
    );
};

/** Normalize `v61.0` or `61.0` to `61.0`. */
export const normalizeApiVersion = (apiVersion: string): string | undefined => {
    const trimmed = apiVersion.trim();
    return /^v?\d+(\.\d+)?$/.test(trimmed) ? trimmed.replace(/^v/, "") : undefined;
};

const segment = encodeURIComponent;

const make = Effect.fnUntraced(function* (options: Options) {
    const instanceUrl = options.instanceUrl.trim().replace(/\/+$/, "");
    const apiVersion = normalizeApiVersion(options.apiVersion);
    if (!/^https?:\/\/[^/]+/i.test(instanceUrl))
        return yield* Effect.fail(
            failure(
                "make",
                new Reasons.InvalidConfiguration({
                    message: `Invalid Salesforce instance URL "${options.instanceUrl}".`,
                })
            )
        );
    if (apiVersion === undefined)
        return yield* Effect.fail(
            failure(
                "make",
                new Reasons.InvalidConfiguration({
                    message: `Invalid Salesforce API version "${options.apiVersion}".`,
                })
            )
        );
    const http = yield* HttpClient.HttpClient;
    const data = (path: string) => `/services/data/v${apiVersion}${path}`;

    const transport = (operation: string) => (error: HttpClientError.HttpClientError) =>
        failure(
            operation,
            new Reasons.TransportError({
                message: error.message,
                // An egress failure, such as an expired connection, is the transport error's cause.
                cause: error.reason._tag === "TransportError" ? (error.reason.cause ?? error) : error,
            })
        );

    /** Send a request and return its JSON body, or undefined for 204 No Content. */
    const send = Effect.fnUntraced(function* (operation: string, path: string, init: RequestOptions = {}) {
        const url = /^https?:\/\//i.test(path)
            ? path
            : `${instanceUrl}${path.startsWith("/") ? path : `/${path}`}`;
        let request = HttpClientRequest.make(init.method ?? (init.body === undefined ? "GET" : "POST"))(url, {
            urlParams: Object.entries(init.urlParams ?? {}).flatMap(([key, value]) =>
                value === undefined ? [] : [[key, value] as const]
            ),
        }).pipe(HttpClientRequest.acceptJson);
        if (init.body !== undefined) request = HttpClientRequest.bodyJsonUnsafe(request, init.body);
        if (options.accessToken !== undefined)
            request = HttpClientRequest.bearerToken(request, yield* options.accessToken);
        const response = yield* http.execute(request).pipe(Effect.mapError(transport(operation)));
        if (response.status >= 200 && response.status < 300) {
            if (response.status === 204) return undefined;
            const text = yield* response.text.pipe(Effect.mapError(transport(operation)));
            if (text === "") return undefined;
            return yield* Effect.try({
                try: () => JSON.parse(text) as unknown,
                catch: (cause) =>
                    failure(
                        operation,
                        new Reasons.InvalidResponse({
                            message: "Salesforce sent a body that isn't JSON.",
                            cause,
                        })
                    ),
            });
        }
        const text = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
        let details: unknown = text;
        try {
            details = JSON.parse(text);
        } catch {
            // Keep a body that isn't JSON as text.
        }
        return yield* Effect.fail(apiFailure(operation, response.status, details));
    });

    const decode =
        <S extends Schema.Decoder<unknown>>(operation: string, schema: S) =>
        (value: unknown): Effect.Effect<S["Type"], SalesforceError> =>
            Schema.decodeUnknownEffect(schema)(value).pipe(
                Effect.mapError((issue) =>
                    failure(
                        operation,
                        new Reasons.InvalidResponse({
                            message: `Salesforce returned an unexpected response: ${issue.message}`,
                            cause: issue,
                        })
                    )
                )
            ) as Effect.Effect<S["Type"], SalesforceError>;

    const request = <S extends Schema.Decoder<unknown>>(
        operation: string,
        schema: S,
        path: string,
        requestOptions?: RequestOptions
    ): Effect.Effect<S["Type"], SalesforceError> =>
        Effect.flatMap(send(operation, path, requestOptions), decode(operation, schema)).pipe(
            Effect.withSpan(`SalesforceClient.${operation}`)
        );

    /** Salesforce answers updates and deletes with 204 No Content; report them as save results. */
    const saved = (operation: string, path: string, requestOptions: RequestOptions, id: string) =>
        Effect.as(send(operation, path, requestOptions), {
            id,
            success: true,
            errors: [],
        } as SalesforceSaveResult);

    const actionPath = (kind: "flow" | "standard", apiName: string) =>
        `/actions/${kind === "flow" ? "custom/flow" : "standard"}/${segment(apiName)}`;

    const describeInvocableActions = Effect.fnUntraced(function* (
        actions: ReadonlyArray<SalesforceInvocableActionDescribeRequest>
    ) {
        const describes: Array<SalesforceInvocableActionDescribe | undefined> = [];
        for (let offset = 0; offset < actions.length; offset += COMPOSITE_REQUEST_LIMIT) {
            const batch = actions.slice(offset, offset + COMPOSITE_REQUEST_LIMIT);
            const response = yield* request(
                "describeInvocableActions",
                CompositeBatchResponse,
                data("/composite/batch"),
                {
                    method: "POST",
                    body: {
                        haltOnError: false,
                        batchRequests: batch.map((action) => ({
                            method: "GET",
                            url: `v${apiVersion}${actionPath(action.kind, action.apiName)}`,
                        })),
                    },
                }
            );
            if (response.results.length !== batch.length)
                return yield* Effect.fail(
                    failure(
                        "describeInvocableActions",
                        new Reasons.InvalidResponse({
                            message: "Salesforce returned the wrong number of batch results.",
                        })
                    )
                );
            for (const { statusCode, result } of response.results) {
                if (statusCode >= 200 && statusCode < 300) {
                    describes.push(
                        yield* decode("describeInvocableActions", SalesforceInvocableActionDescribe)(result)
                    );
                    continue;
                }
                const error = apiFailure("describeInvocableActions", statusCode, result);
                if (!Reasons.isMissingDescription(error)) return yield* Effect.fail(error);
                describes.push(undefined);
            }
        }
        return describes;
    });

    return SalesforceClient.of({
        instanceUrl,
        apiVersion,
        request,
        describeGlobal: request("describeGlobal", SalesforceGlobalDescribe, data("/sobjects")),
        describeSObject: (name) =>
            request(
                "describeSObject",
                SalesforceSObjectDescribe,
                data(`/sobjects/${segment(name)}/describe`)
            ),
        query: (soql) => request("query", SalesforceQueryResult, data("/query"), { urlParams: { q: soql } }),
        queryMore: (nextRecordsUrl) => request("queryMore", SalesforceQueryResult, nextRecordsUrl),
        createRecord: (name, fields) =>
            request("createRecord", SalesforceSaveResult, data(`/sobjects/${segment(name)}`), {
                method: "POST",
                body: fields,
            }),
        updateRecord: (name, id, fields) =>
            saved(
                "updateRecord",
                data(`/sobjects/${segment(name)}/${segment(id)}`),
                { method: "PATCH", body: fields },
                id
            ),
        deleteRecord: (name, id) =>
            saved(
                "deleteRecord",
                data(`/sobjects/${segment(name)}/${segment(id)}`),
                { method: "DELETE" },
                id
            ),
        listFlowActions: request(
            "listFlowActions",
            SalesforceInvocableActionList,
            data("/actions/custom/flow")
        ),
        listStandardActions: request(
            "listStandardActions",
            SalesforceInvocableActionList,
            data("/actions/standard")
        ),
        describeFlowAction: (apiName) =>
            request(
                "describeFlowAction",
                SalesforceInvocableActionDescribe,
                data(actionPath("flow", apiName))
            ),
        describeStandardAction: (apiName) =>
            request(
                "describeStandardAction",
                SalesforceInvocableActionDescribe,
                data(actionPath("standard", apiName))
            ),
        describeInvocableActions,
        invokeFlowAction: (apiName, inputs) =>
            request(
                "invokeFlowAction",
                Schema.Array(SalesforceInvocableActionResult),
                data(actionPath("flow", apiName)),
                {
                    method: "POST",
                    body: { inputs },
                }
            ),
        invokeStandardAction: (apiName, inputs) =>
            request(
                "invokeStandardAction",
                Schema.Array(SalesforceInvocableActionResult),
                data(actionPath("standard", apiName)),
                { method: "POST", body: { inputs } }
            ),
    });
});
