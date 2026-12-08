import { BackendError } from "@party-stack/ontology-backend";
import { Effect, Fiber, Stream } from "effect";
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
 * A connection's egress as an Effect `HttpClient`, for clients built on one. Like
 * `toWebEgress`, requests belong to the acquiring scope: closing it cancels requests in
 * flight, and later requests fail. An egress failure, such as a connection that needs
 * authentication, is the cause of the `TransportError` the client fails with.
 */
export const toHttpClient = Effect.fnUntraced(function* (
    egress: ConnectionEgress | ConnectionEgressHandlers
) {
    const scope = yield* Effect.scope;
    const owned = <A>(work: Effect.Effect<A, BackendError>) =>
        Effect.suspend(() =>
            scope.state._tag === "Closed"
                ? Effect.fail(
                      new BackendError({
                          operation: "connect.egress",
                          kind: "Unavailable",
                          retryable: false,
                          message: "The selected connection was released.",
                      })
                  )
                : Effect.acquireUseRelease(Effect.forkIn(work, scope), Fiber.join, Fiber.interrupt)
        );
    return HttpClient.make((request, url, signal) =>
        Effect.gen(function* () {
            const body = yield* toBody(request);
            const response = yield* owned(
                egress.fetch(
                    new Request(url, {
                        method: request.method,
                        headers: Object.entries(request.headers),
                        body,
                        signal,
                        ...(body instanceof ReadableStream ? { duplex: "half" } : {}),
                    } as RequestInit)
                )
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
});
