import { Effect, Deferred, Fiber } from "effect";
import { expect, it } from "vite-plus/test";
import { workerWebSocket } from "../src/webSocket.js";

const url = "wss://api.example/stream?name=orders";
it("the Workers upgrade pins the URL and handshake and releases on interruption", async () => {
    const requests: Request[] = [];
    const dial = workerWebSocket(async (req) => {
        requests.push(req);
        const { 0: client, 1: server } = new WebSocketPair();
        server.accept();
        server.addEventListener("close", () => server.close());
        return new Response(null, { status: 101, webSocket: client });
    });
    const peers = await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const bearer = yield* dial(url, { headers: { authorization: "Bearer synthetic-key" } });
                const protocols = yield* dial(url, { protocols: ["Bearer-example", "format"] });
                expect(yield* Effect.isFailure(dial("ws://api.example/stream", {}))).toBe(true);
                expect(requests).toHaveLength(2);
                expect(
                    requests.map((r) => [
                        r.headers.get("authorization"),
                        r.headers.get("sec-websocket-protocol"),
                    ])
                ).toEqual([
                    ["Bearer synthetic-key", null],
                    [null, "Bearer-example, format"],
                ]);
                for (const request of requests) {
                    expect(request.url).toBe("https://api.example/stream?name=orders");
                    expect(request.redirect).toBe("manual");
                    expect(request.headers.get("upgrade")).toBe("websocket");
                }
                return [bearer, protocols];
            })
        )
    );
    for (const peer of peers) expect(peer.readyState).toBeGreaterThanOrEqual(2);
});
it("declines redirects and closes a peer arriving after cancellation", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const rejected = workerWebSocket(async () => Response.redirect("https://other.example"));
                expect(
                    yield* Effect.isFailure(rejected(url, { headers: { authorization: "Bearer synthetic" } }))
                ).toBe(true);
                const started = yield* Deferred.make<void>();
                let resolve!: (response: Response) => void;
                const promise = new Promise<Response>((complete) => {
                    resolve = complete;
                });
                const dial = workerWebSocket(() => {
                    Deferred.doneUnsafe(started, Effect.void);
                    return promise;
                });
                const waiting = yield* Effect.forkScoped(dial(url, {}));
                yield* Deferred.await(started);
                yield* Fiber.interrupt(waiting);
                const { 0: client, 1: server } = new WebSocketPair();
                server.accept();
                const closed = yield* Deferred.make<void>();
                server.addEventListener("close", () => {
                    server.close();
                    Deferred.doneUnsafe(closed, Effect.void);
                });
                resolve(new Response(null, { status: 101, webSocket: client }));
                yield* Deferred.await(closed).pipe(Effect.timeout(1000));
                expect(client.readyState).toBeGreaterThanOrEqual(2);
            })
        )
    );
});
