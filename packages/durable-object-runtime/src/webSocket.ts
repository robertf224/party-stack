import { Effect } from "effect";
import type { IngressTransport } from "@party-stack/ontology-server/http";
import type { PlatformEgress } from "@party-stack/runtime";

const failed = () => new Error("WebSocket upgrade failed.");

/** Use a Workers fetch upgrade so the caller can pin the destination and
 * supply authentication. A normal WebSocket constructor can follow redirects
 * and does not support an Authorization header. The optional transport is a
 * trusted Fetcher (for example a service binding). It must honor manual redirects. */
export const workerWebSocket =
    (
        fetcher: (request: Request) => Promise<Response> = (request) => fetch(request)
    ): NonNullable<PlatformEgress["createWebSocket"]> =>
    (url, handshake) =>
        Effect.acquireRelease(
            Effect.tryPromise({
                try: async (signal) => {
                    const target = new URL(url);
                    if (target.protocol !== "wss:" || target.username || target.password || target.hash)
                        throw failed();
                    target.protocol = "https:";
                    const headers = new Headers({ Upgrade: "websocket" });
                    for (const [key, value] of Object.entries(handshake.headers ?? {}))
                        headers.set(key, value);
                    if (handshake.protocols?.length)
                        headers.set("sec-websocket-protocol", handshake.protocols.join(", "));
                    const response = await fetcher(
                        new Request(target.href, { headers, redirect: "manual", signal, credentials: "omit" })
                    );
                    const peer = response.webSocket;
                    if (!peer) {
                        await response.body?.cancel().catch(() => {});
                        throw failed();
                    }
                    peer.binaryType = "arraybuffer";
                    peer.accept();
                    if (response.status !== 101 || response.redirected || signal.aborted) {
                        peer.close();
                        throw failed();
                    }
                    return peer;
                },
                catch: failed,
            }),
            (peer) =>
                Effect.sync(() => {
                    if (peer.readyState < 2) peer.close();
                }),
            { interruptible: true }
        );

/** Call with the original incoming request. Only trusted Workers metadata
 * can satisfy country restrictions. Allocate the pair after admission. */
export function workerIngress(request: Request): IngressTransport {
    const country = request.cf?.country;
    return {
        ...(typeof country === "string" && { country }),
        acceptWebSocket() {
            const { 0: client, 1: socket } = new WebSocketPair();
            socket.binaryType = "arraybuffer";
            socket.accept();
            return { socket, response: new Response(null, { status: 101, webSocket: client }) };
        },
    };
}
