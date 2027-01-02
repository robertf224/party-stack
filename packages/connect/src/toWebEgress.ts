import { BackendError } from "@party-stack/ontology-backend";
import { Effect, Exit, Fiber, Scope } from "effect";
import { hostedRequest, relativePath, type HostedEgress } from "./hostedRequest.js";
import type { ConnectionEgress, ConnectionEgressHandlers } from "./types.js";

type Local = ConnectionEgress | ConnectionEgressHandlers;
type DeviceWeb = {
    fetch: typeof globalThis.fetch;
    createWebSocket: (url: string | URL, protocols?: string | string[]) => Promise<WebSocket>;
};
type HostedWeb = {
    fetch: typeof globalThis.fetch;
    openWebSocket: (url: string) => ReturnType<HostedEgress["client"]["webSocket"]>;
};
/** Promise boundary for third-party SDKs. Operations remain owned by the
 * acquiring scope; closing it cancels in-flight work and rejects later calls.
 */
export function toWebEgress(egress: Local): Effect.Effect<DeviceWeb, never, Scope.Scope>;
export function toWebEgress(egress: HostedEgress): Effect.Effect<HostedWeb, never, Scope.Scope>;
export function toWebEgress(
    egress: Local | HostedEgress
): Effect.Effect<DeviceWeb | HostedWeb, never, Scope.Scope>;
export function toWebEgress(egress: Local | HostedEgress) {
    return bridge(egress);
}
const bridge = Effect.fnUntraced(function* (egress: Local | HostedEgress) {
    const scope = yield* Effect.scope;
    const run = Effect.runPromiseWith(yield* Effect.context<never>());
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
    const fetch: typeof globalThis.fetch = async (input, init) => {
        let request: Request;
        try {
            request = new Request(input, init);
        } catch {
            // Fetch implementations can include the URL, even its credentials.
            throw new BackendError({
                operation: "egress.fetch",
                kind: "InvalidRequest",
                message: "Invalid HTTP request.",
                retryable: false,
            });
        }
        const work =
            "client" in egress
                ? hostedRequest(
                      egress,
                      new URL(request.url),
                      request.method,
                      request.headers,
                      request.signal,
                      request.body
                  )
                : egress.fetch(request);
        return run(owned(work), { signal: request.signal });
    };
    if ("client" in egress)
        return {
            fetch,
            // Use a child scope of both owners. A watcher disconnect, or releasing
            // the adapter before its caller, independently closes the physical socket.
            openWebSocket: Effect.fnUntraced(function* (value: string) {
                const url = yield* Effect.try({
                    try: () => new URL(value),
                    catch: () =>
                        new BackendError({
                            operation: "egress.webSocket",
                            kind: "InvalidRequest",
                            message: "Invalid socket URL.",
                            retryable: false,
                        }),
                });
                const path = yield* relativePath(egress.origin, url, true);
                const socket = yield* Effect.acquireRelease(Scope.fork(scope), (s) =>
                    Scope.close(s, Exit.void)
                );
                return yield* owned(egress.client.webSocket(path).pipe(Scope.provide(socket)));
            }),
        } satisfies HostedWeb;
    return {
        fetch,
        createWebSocket: (url: string | URL, protocols?: string | string[]) =>
            run(owned(egress.createWebSocket(url, protocols))),
    };
});
