import { serve } from "@party-stack/ontology-server/http";
import { ingressAuthority, ingress } from "@party-stack/ontology-spec";
import { Effect, Deferred, Fiber } from "effect";
import { expect, it } from "vite-plus/test";
import { workerIngress, workerWebSocket } from "../src/webSocket.js";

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

it("the Workers listener checks a live publication before accepting and delivering WebSocket frames", async () => {
    const root = ingressAuthority("https://chat.example/tenant", { methods: [], webSocket: true });
    const child = ingress(root, { pathPrefix: "/tenant/rooms" });
    let published = true;
    const seen: string[] = [];
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const receiving = yield* Deferred.make<void>();
                const released = yield* Deferred.make<void>();
                const http = yield* serve(root, {
                    "/rooms/:id": {
                        publication: Effect.sync(() => (published ? child : undefined)),
                        fetch: (request, ctx) =>
                            request.headers.get("authorization") !== "own"
                                ? new Response(null, { status: 401 })
                                : ctx.upgrade((peer) =>
                                      Effect.gen(function* () {
                                          yield* Effect.addFinalizer(() =>
                                              Deferred.succeed(released, undefined)
                                          );
                                          const value = yield* peer.receive();
                                          if (value === null) return;
                                          seen.push(ctx.params.id!);
                                          yield* peer.send(value);
                                          yield* Deferred.succeed(receiving, undefined);
                                          if ((yield* peer.receive()) !== null) seen.push("revoked");
                                      })
                                  ),
                    },
                });
                const call = (token = "own", origin = root.origin) => {
                    const request = new Request(root.origin + "/tenant/rooms/blue", {
                        headers: { upgrade: "websocket", authorization: token, origin },
                    });
                    return http(request, workerIngress(request));
                };
                expect((yield* call("other")).status).toBe(401);
                expect((yield* call("own", "https://another.example")).status).toBe(403);
                const response = yield* call();
                expect(response.status).toBe(101);
                const client = response.webSocket!;
                client.binaryType = "arraybuffer";
                client.accept();
                const message = new Promise<ArrayBuffer>((resolve) =>
                    client.addEventListener("message", (e) => resolve(e.data as ArrayBuffer), { once: true })
                );
                client.send(new Uint8Array([0, 255, 137]));
                expect([...new Uint8Array(yield* Effect.promise(() => message))]).toEqual([0, 255, 137]);
                yield* Deferred.await(receiving);
                published = false;
                client.send("cannot deliver");
                yield* Deferred.await(released);
                expect(seen).toEqual(["blue"]);
                expect((yield* call()).status).toBe(403);
                client.close();
            })
        )
    );
});
