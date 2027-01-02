import { assert, describe, it } from "@effect/vitest";
import { Deferred, Effect, Exit, Fiber, Layer, Option, Redacted } from "effect";
import { HttpClient, HttpClientError, type HttpClientRequest, HttpClientResponse } from "effect/http";
import { SalesforceClient, type Options } from "./SalesforceClient.js";
import type { SalesforceError } from "./SalesforceError.js";

interface Sent {
    readonly method: string;
    readonly url: URL;
    readonly authorization: string | undefined;
    readonly body: unknown;
}

/** A fake Salesforce: `respond` answers each request, and every request is recorded. */
const fakeSalesforce = (
    respond: (
        sent: Sent,
        request: HttpClientRequest.HttpClientRequest
    ) => Response | Effect.Effect<Response, HttpClientError.HttpClientError>
) => {
    const sent: Array<Sent> = [];
    const client = HttpClient.make((request: HttpClientRequest.HttpClientRequest, url) => {
        const body =
            request.body._tag === "Uint8Array"
                ? JSON.parse(new TextDecoder().decode(request.body.body))
                : undefined;
        const entry = { method: request.method, url, authorization: request.headers.authorization, body };
        sent.push(entry);
        const answer = respond(entry, request);
        return Effect.map(Effect.isEffect(answer) ? answer : Effect.succeed(answer), (response) =>
            HttpClientResponse.fromWeb(request, response)
        );
    });
    return { sent, layer: Layer.succeed(HttpClient.HttpClient, client) };
};

const getClient = Effect.gen(function* () {
    return yield* SalesforceClient;
});

const options: Options = {
    instanceUrl: "https://example.my.salesforce.com/",
    apiVersion: "v61.0",
    accessToken: Effect.succeed(Redacted.make("secret-token")),
};

const withClient = <A, E>(
    fake: ReturnType<typeof fakeSalesforce>,
    effect: Effect.Effect<A, E, SalesforceClient>,
    clientOptions: Options = options
) => effect.pipe(Effect.provide(SalesforceClient.layer(clientOptions).pipe(Layer.provide(fake.layer))));

const reasonOf = <A>(exit: Exit.Exit<A, SalesforceError>) => {
    const error = Exit.findErrorOption(exit);
    assert.isTrue(Option.isSome(error), "expected a failure");
    return Option.getOrThrow(error).reason;
};

const field = (name: string) => ({
    autoNumber: false,
    calculated: false,
    createable: true,
    defaultedOnCreate: false,
    label: name,
    name,
    nillable: true,
    picklistValues: [],
    type: "string",
    updateable: true,
    length: 255,
});

describe("SalesforceClient", () => {
    it.effect("normalizes the instance URL and API version", () => {
        const fake = fakeSalesforce(() => Response.json({ sobjects: [] }));
        return withClient(
            fake,
            Effect.gen(function* () {
                const client = yield* SalesforceClient;
                assert.strictEqual(client.instanceUrl, "https://example.my.salesforce.com");
                assert.strictEqual(client.apiVersion, "61.0");
                yield* client.describeGlobal;
                assert.strictEqual(
                    fake.sent[0]?.url.toString(),
                    "https://example.my.salesforce.com/services/data/v61.0/sobjects"
                );
            })
        );
    });

    it.effect("rejects an unusable configuration", () =>
        Effect.gen(function* () {
            const fake = fakeSalesforce(() => Response.json({}));
            for (const bad of [
                { ...options, apiVersion: "latest" },
                { ...options, instanceUrl: "example.com" },
            ]) {
                const exit = yield* Effect.exit(withClient(fake, getClient, bad));
                assert.strictEqual(reasonOf(exit)._tag, "InvalidConfiguration");
            }
        })
    );

    it.effect("sends the access token and SOQL, and decodes records with their extra fields", () => {
        const fake = fakeSalesforce(() =>
            Response.json({
                totalSize: 1,
                done: true,
                records: [{ attributes: { type: "Account" }, Id: "001", Name: "Acme" }],
            })
        );
        return withClient(
            fake,
            Effect.gen(function* () {
                const client = yield* SalesforceClient;
                const result = yield* client.query("SELECT Id, Name FROM Account");
                assert.deepStrictEqual(result.records[0], {
                    attributes: { type: "Account" },
                    Id: "001",
                    Name: "Acme",
                });
                const sent = fake.sent[0]!;
                assert.strictEqual(sent.authorization, "Bearer secret-token");
                assert.strictEqual(sent.url.pathname, "/services/data/v61.0/query");
                assert.strictEqual(sent.url.searchParams.get("q"), "SELECT Id, Name FROM Account");
            })
        );
    });

    it.effect("leaves authentication to the HttpClient when there is no access token", () => {
        const fake = fakeSalesforce(() => Response.json({ sobjects: [] }));
        return withClient(
            fake,
            Effect.gen(function* () {
                yield* (yield* SalesforceClient).describeGlobal;
                assert.strictEqual(fake.sent[0]?.authorization, undefined);
            }),
            { instanceUrl: options.instanceUrl, apiVersion: "61.0" }
        );
    });

    it.effect("follows relative nextRecordsUrl paths", () => {
        const fake = fakeSalesforce(() =>
            Response.json({ totalSize: 3, done: true, records: [{ Id: "3" }] })
        );
        return withClient(
            fake,
            Effect.gen(function* () {
                const client = yield* SalesforceClient;
                yield* client.queryMore("/services/data/v61.0/query/01gNEXT-2000");
                assert.strictEqual(
                    fake.sent[0]?.url.toString(),
                    "https://example.my.salesforce.com/services/data/v61.0/query/01gNEXT-2000"
                );
            })
        );
    });

    it.effect("reports Salesforce errors with their status and error code", () => {
        const fake = fakeSalesforce(() =>
            Response.json([{ message: "Session expired or invalid", errorCode: "INVALID_SESSION_ID" }], {
                status: 401,
            })
        );
        return withClient(
            fake,
            Effect.gen(function* () {
                const exit = yield* Effect.exit((yield* SalesforceClient).describeSObject("Account"));
                const reason = reasonOf(exit);
                assert.strictEqual(reason._tag, "ApiError");
                if (reason._tag !== "ApiError") return;
                assert.strictEqual(reason.status, 401);
                assert.strictEqual(reason.errorCode, "INVALID_SESSION_ID");
                assert.strictEqual(reason.message, "Session expired or invalid");
            })
        );
    });

    it.effect("keeps a non-JSON error body as text", () => {
        const fake = fakeSalesforce(() => new Response("Service Unavailable", { status: 503 }));
        return withClient(
            fake,
            Effect.gen(function* () {
                const reason = reasonOf(yield* Effect.exit((yield* SalesforceClient).describeGlobal));
                assert.strictEqual(reason._tag, "ApiError");
                if (reason._tag !== "ApiError") return;
                assert.strictEqual(reason.details, "Service Unavailable");
                assert.strictEqual(reason.message, "Salesforce request failed with status 503.");
            })
        );
    });

    it.effect("fails with InvalidResponse when a response has the wrong shape", () => {
        const fake = fakeSalesforce(() => Response.json({ name: "Account", fields: "not a list" }));
        return withClient(
            fake,
            Effect.gen(function* () {
                const exit = yield* Effect.exit((yield* SalesforceClient).describeSObject("Account"));
                assert.strictEqual(reasonOf(exit)._tag, "InvalidResponse");
            })
        );
    });

    it.effect("keeps the cause of a transport failure, such as a failed egress", () => {
        const egressFailure = { _tag: "EgressFailure" };
        const fake = fakeSalesforce((_, request) =>
            Effect.fail(
                new HttpClientError.HttpClientError({
                    reason: new HttpClientError.TransportError({ request, cause: egressFailure }),
                })
            )
        );
        return withClient(
            fake,
            Effect.gen(function* () {
                const reason = reasonOf(yield* Effect.exit((yield* SalesforceClient).describeGlobal));
                assert.strictEqual(reason._tag, "TransportError");
                if (reason._tag === "TransportError") assert.strictEqual(reason.cause, egressFailure);
            })
        );
    });

    it.effect("creates, updates and deletes records", () => {
        const fake = fakeSalesforce((sent) =>
            sent.method === "POST"
                ? Response.json({ id: "00T1", success: true, errors: [] }, { status: 201 })
                : new Response(null, { status: 204 })
        );
        return withClient(
            fake,
            Effect.gen(function* () {
                const client = yield* SalesforceClient;
                assert.deepStrictEqual(yield* client.createRecord("Task", { Subject: "Call" }), {
                    id: "00T1",
                    success: true,
                    errors: [],
                });
                assert.deepStrictEqual(yield* client.updateRecord("Task", "00T1", { Status: "Done" }), {
                    id: "00T1",
                    success: true,
                    errors: [],
                });
                assert.deepStrictEqual(yield* client.deleteRecord("Task", "00T1"), {
                    id: "00T1",
                    success: true,
                    errors: [],
                });
                assert.deepStrictEqual(
                    fake.sent.map((sent) => [sent.method, sent.url.pathname, sent.body]),
                    [
                        ["POST", "/services/data/v61.0/sobjects/Task", { Subject: "Call" }],
                        ["PATCH", "/services/data/v61.0/sobjects/Task/00T1", { Status: "Done" }],
                        ["DELETE", "/services/data/v61.0/sobjects/Task/00T1", undefined],
                    ]
                );
            })
        );
    });

    it.effect("describes sObjects, keeping fields the schema doesn't name", () => {
        const fake = fakeSalesforce(() =>
            Response.json({
                createable: true,
                deletable: true,
                fields: [field("Subject")],
                label: "Task",
                labelPlural: "Tasks",
                name: "Task",
                queryable: true,
                updateable: true,
                keyPrefix: "00T",
            })
        );
        return withClient(
            fake,
            Effect.gen(function* () {
                const describe = yield* (yield* SalesforceClient).describeSObject("Task");
                assert.strictEqual(describe.keyPrefix, "00T");
                assert.strictEqual(describe.fields[0]?.length, 255);
            })
        );
    });

    it.effect("invokes Flow and standard actions with an inputs payload", () => {
        const fake = fakeSalesforce(() =>
            Response.json([{ actionName: "Close_Task", isSuccess: true, outputValues: { closed: true } }])
        );
        return withClient(
            fake,
            Effect.gen(function* () {
                const client = yield* SalesforceClient;
                const flow = yield* client.invokeFlowAction("Close_Task", [{ recordId: "00T1" }]);
                assert.deepStrictEqual(flow[0]?.outputValues, { closed: true });
                yield* client.invokeStandardAction("emailSimple", [{ emailBody: "hi" }]);
                assert.deepStrictEqual(
                    fake.sent.map((sent) => [sent.url.pathname, sent.body]),
                    [
                        [
                            "/services/data/v61.0/actions/custom/flow/Close_Task",
                            { inputs: [{ recordId: "00T1" }] },
                        ],
                        [
                            "/services/data/v61.0/actions/standard/emailSimple",
                            { inputs: [{ emailBody: "hi" }] },
                        ],
                    ]
                );
            })
        );
    });

    it.effect("reads action lists in each form Salesforce answers with", () =>
        Effect.gen(function* () {
            const bodies: ReadonlyArray<unknown> = [
                [{ name: "A" }],
                { actions: [{ name: "A", label: "A" }] },
                { A: "/services/data/v61.0/actions/standard/A" },
            ];
            for (const body of bodies) {
                const fake = fakeSalesforce(() => Response.json(body));
                const list = yield* withClient(
                    fake,
                    Effect.flatMap(getClient, (client) => client.listStandardActions)
                );
                assert.deepStrictEqual(list as unknown, body);
            }
        })
    );

    it.effect("a Composite failure or missing result cannot hide a requested action", () =>
        Effect.gen(function* () {
            for (const results of [
                [{ statusCode: 429, result: [{ errorCode: "REQUEST_LIMIT_EXCEEDED" }] }],
                [],
                [
                    { statusCode: 404, result: [] },
                    { statusCode: 404, result: [] },
                ],
            ]) {
                const fake = fakeSalesforce(() => Response.json({ results }));
                const failure = yield* Effect.flip(
                    withClient(
                        fake,
                        Effect.flatMap(getClient, (client) =>
                            client.describeInvocableActions([{ apiName: "Lookup", kind: "flow" }])
                        )
                    )
                );
                if (results.length === 1) {
                    assert.strictEqual(failure.reason._tag, "ApiError");
                    if (failure.reason._tag === "ApiError") {
                        assert.strictEqual(failure.reason.status, 429);
                        assert.strictEqual(failure.reason.errorCode, "REQUEST_LIMIT_EXCEEDED");
                    }
                } else assert.strictEqual(failure.reason._tag, "InvalidResponse");
            }
        })
    );

    it.effect("describes actions in Composite Batch requests of 25, leaving missing ones undefined", () => {
        const fake = fakeSalesforce((sent) => {
            const requests = (sent.body as { batchRequests: Array<{ url: string }> }).batchRequests;
            return Response.json({
                hasErrors: true,
                results: requests.map((request, index) =>
                    index === 1
                        ? { statusCode: 404, result: [{ errorCode: "NOT_FOUND" }] }
                        : { statusCode: 200, result: { name: request.url.split("/").at(-1), inputs: [] } }
                ),
            });
        });
        return withClient(
            fake,
            Effect.gen(function* () {
                const client = yield* SalesforceClient;
                const names = Array.from({ length: 30 }, (_, index) => `Flow_${index}`);
                const describes = yield* client.describeInvocableActions(
                    names.map((apiName, index) => ({ kind: index % 2 === 0 ? "flow" : "standard", apiName }))
                );
                assert.strictEqual(fake.sent.length, 2);
                assert.strictEqual(describes.length, 30);
                assert.strictEqual(describes[0]?.name, "Flow_0");
                assert.isUndefined(describes[1]);
                assert.isUndefined(describes[26]);
                assert.strictEqual(describes[29]?.name, "Flow_29");
                const first = (fake.sent[0]!.body as { batchRequests: Array<{ url: string }> }).batchRequests;
                assert.strictEqual(first.length, 25);
                assert.strictEqual(first[0]?.url, "v61.0/actions/custom/flow/Flow_0");
                assert.strictEqual(first[1]?.url, "v61.0/actions/standard/Flow_1");
            })
        );
    });

    it.effect("cancels an in-flight request when interrupted", () =>
        Effect.gen(function* () {
            const started = yield* Deferred.make<void>();
            const cancelled = yield* Deferred.make<void>();
            const http = HttpClient.make(() =>
                Deferred.succeed(started, undefined).pipe(
                    Effect.andThen(Effect.never),
                    Effect.onInterrupt(() => Deferred.succeed(cancelled, undefined))
                )
            );
            const fiber = yield* getClient.pipe(
                Effect.flatMap((client) => client.describeGlobal),
                Effect.provide(
                    SalesforceClient.layer(options).pipe(
                        Layer.provide(Layer.succeed(HttpClient.HttpClient, http))
                    )
                ),
                Effect.forkChild
            );
            yield* Deferred.await(started);
            yield* Fiber.interrupt(fiber);
            yield* Deferred.await(cancelled);
        })
    );
});
