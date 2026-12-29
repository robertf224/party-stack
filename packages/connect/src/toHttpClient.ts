import { BackendError } from "@party-stack/ontology-backend";
import { egressMethods } from "@party-stack/ontology-spec";
import { Effect, Stream } from "effect";
import { HttpClient, HttpClientError, type HttpClientRequest, HttpClientResponse } from "effect/http";
import type { ConnectionEgress, ConnectionEgressHandlers } from "./types.js";
import type { OpenedEgress } from "@party-stack/ontology-backend/owned";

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
export const toHttpClient = (
    egress:
        | ConnectionEgress
        | ConnectionEgressHandlers
        | {
              /** Pin absolute URLs from an SDK to this origin before passing a relative
               * path to a hosted grant. Never redirect a foreign URL into the grant. */
              readonly origin: string;
              readonly client: Pick<OpenedEgress, "fetch">;
          }
): HttpClient.HttpClient =>
    HttpClient.make((request, url, signal) =>
        Effect.gen(function* () {
            const body = yield* toBody(request);
            if ("client" in egress) {
                const method = egressMethods.find((m) => m === request.method);
                if (!method || url.origin !== egress.origin || url.username || url.password || url.hash)
                    return yield* new BackendError({
                        operation: "egress.fetch",
                        kind: "Forbidden",
                        retryable: false,
                        message: "The request is outside the approved origin or method set.",
                    });
                // The egress transport creates a new request. Never propagate
                // ambient trace context across this boundary or forward a caller's
                // framing. All other headers still have to pass the grant.
                const headers = new Headers(Object.entries(request.headers));
                for (const name of ["b3", "traceparent", "tracestate", "baggage", "content-length"])
                    headers.delete(name);
                const response = yield* egress.client.fetch(url.pathname + url.search, {
                    method,
                    headers,
                    body,
                    signal,
                });
                return HttpClientResponse.fromWeb(request, response);
            }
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
