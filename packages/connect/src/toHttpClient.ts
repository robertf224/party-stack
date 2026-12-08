import { Effect, Stream } from "effect";
import { HttpClient, HttpClientError, type HttpClientRequest, HttpClientResponse } from "effect/http";
import type { ConnectionEgress, ConnectionEgressHandlers } from "./types.js";

const toBody = (request: HttpClientRequest.HttpClientRequest) =>
    Effect.gen(function* () {
        const body = request.body;
        switch (body._tag) {
            case "Empty":
                return undefined;
            case "Uint8Array":
                return body.body as Uint8Array<ArrayBuffer>;
            case "Raw":
                return body.body as BodyInit;
            case "FormData":
                return body.formData;
            case "Stream":
                return yield* Stream.toReadableStreamEffect(body.stream);
        }
    });

/**
 * An egress's `fetch` as an Effect `HttpClient`, for Effect clients such as
 * `@party-stack/salesforce-client`. Requests run in the calling fiber, so interrupting one
 * cancels it. An egress failure, such as a connection that needs authentication, is the
 * cause of the `TransportError` the client fails with.
 */
export const toHttpClient = (egress: ConnectionEgress | ConnectionEgressHandlers): HttpClient.HttpClient =>
    HttpClient.make((request, url, signal) =>
        Effect.gen(function* () {
            const body = yield* toBody(request);
            const response = yield* egress.fetch(
                new Request(url, {
                    method: request.method,
                    headers: Object.entries(request.headers),
                    body,
                    signal,
                    ...(body instanceof ReadableStream ? { duplex: "half" } : {}),
                } as RequestInit)
            );
            return HttpClientResponse.fromWeb(request, response);
        }).pipe(
            Effect.mapError(
                (cause) =>
                    new HttpClientError.HttpClientError({
                        reason: new HttpClientError.TransportError({
                            request,
                            cause,
                            description: cause.message,
                        }),
                    })
            )
        )
    );
