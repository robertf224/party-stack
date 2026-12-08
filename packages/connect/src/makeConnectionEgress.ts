import { Effect, Stream } from "effect";
import { HttpClient, HttpClientError, type HttpClientRequest, HttpClientResponse } from "effect/http";
import { Socket } from "effect/socket";
import type { ConnectionEgress, ConnectionEgressCore, SocketOptions } from "./types.js";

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

/** An Effect `HttpClient` over an egress's `fetch`. An egress failure is the `TransportError`'s cause. */
const httpClient = (core: ConnectionEgressCore): HttpClient.HttpClient =>
    HttpClient.make((request, url, signal) =>
        Effect.gen(function* () {
            const body = yield* toBody(request);
            const response = yield* core.fetch(url, {
                method: request.method,
                headers: Object.entries(request.headers),
                body,
                signal,
                ...(body instanceof ReadableStream ? { duplex: "half" } : {}),
            } as RequestInit);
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

/** An Effect `Socket` over an egress's `createWebSocket`. An egress failure is the open error's cause. */
const socket =
    (core: ConnectionEgressCore) =>
    (url: string | URL, options: SocketOptions = {}): Effect.Effect<Socket.Socket> =>
        Socket.fromWebSocket(
            // Opening stays interruptible, so releasing a socket that is still opening doesn't wait for it.
            Effect.uninterruptibleMask((restore) =>
                Effect.tap(
                    restore(core.createWebSocket(url, options.protocols)).pipe(
                        Effect.mapError(
                            (cause) =>
                                new Socket.SocketError({
                                    reason: new Socket.SocketOpenError({ kind: "Unknown", cause }),
                                })
                        )
                    ),
                    (webSocket) => Effect.addFinalizer(() => Effect.sync(() => webSocket.close(1000)))
                )
            ),
            { openTimeout: options.openTimeout, disableReconnects: options.disableReconnects }
        );

/**
 * A complete egress from its raw `fetch` and `createWebSocket`: the Effect `http` and `socket`
 * views are built on them, so whoever provides egress, locally or by forwarding it from
 * elsewhere, implements only those two.
 */
export const makeConnectionEgress = (core: ConnectionEgressCore): ConnectionEgress => ({
    fetch: core.fetch,
    createWebSocket: core.createWebSocket,
    http: httpClient(core),
    socket: socket(core),
});
