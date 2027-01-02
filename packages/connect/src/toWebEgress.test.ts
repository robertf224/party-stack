import { Effect, Scope, Exit, Deferred } from "effect";
import { expect, test } from "vite-plus/test";
import { toWebEgress } from "./toWebEgress.js";

test("the SDK Promise bridge cancels with its owner and rejects calls after release", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const scope = yield* Scope.fork(yield* Effect.scope);
                const started = yield* Deferred.make<void>();
                let cancelled = 0;
                let calls = 0;
                const web = yield* toWebEgress({
                    fetch: () =>
                        Effect.gen(function* () {
                            calls++;
                            yield* Deferred.succeed(started, undefined);
                            return yield* Effect.never;
                        }).pipe(
                            Effect.ensuring(
                                Effect.sync(() => {
                                    cancelled++;
                                })
                            )
                        ),
                    createWebSocket: () => Effect.die("unused"),
                }).pipe(Scope.provide(scope));
                const request = web.fetch("https://service.test");
                void request.catch(() => undefined);
                yield* Deferred.await(started);
                yield* Scope.close(scope, Exit.void);
                yield* Effect.promise(() => expect(request).rejects.toBeDefined());
                yield* Effect.promise(() =>
                    expect(web.fetch("https://service.test")).rejects.toMatchObject({ kind: "Unavailable" })
                );
                expect(calls).toBe(1);
                expect(cancelled).toBe(1);
            })
        )
    );
});

test("the SDK request's AbortSignal interrupts native egress", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const started = yield* Deferred.make<void>();
                let cancelled = false;
                const web = yield* toWebEgress({
                    fetch: () =>
                        Deferred.succeed(started, undefined).pipe(
                            Effect.andThen(Effect.never),
                            Effect.ensuring(
                                Effect.sync(() => {
                                    cancelled = true;
                                })
                            )
                        ),
                    createWebSocket: () => Effect.die("unused"),
                });
                const controller = new AbortController();
                const request = web.fetch("https://service.test", { signal: controller.signal });
                void request.catch(() => undefined);
                yield* Deferred.await(started);
                controller.abort();
                yield* Effect.promise(() => expect(request).rejects.toBeDefined());
                expect(cancelled).toBe(true);
            })
        )
    );
});

test("hosted SDK calls are origin pinned and both owning scopes can release a socket", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const endpoints: string[] = [];
                let active = 0;
                const adapter = yield* Scope.fork(yield* Effect.scope);
                const transport = yield* toWebEgress({
                    origin: "https://stack.example",
                    client: {
                        fetch: (path, init) =>
                            Effect.sync(() => {
                                endpoints.push(path);
                                expect(new Headers(init?.headers).has("traceparent")).toBe(false);
                                return new Response();
                            }),
                        webSocket: (path) =>
                            Effect.gen(function* () {
                                endpoints.push(path);
                                active++;
                                yield* Effect.addFinalizer(() =>
                                    Effect.sync(() => {
                                        active--;
                                    })
                                );
                                return {
                                    send: () => Effect.void,
                                    receive: () => Effect.never,
                                    close: () => Effect.void,
                                };
                            }),
                    },
                }).pipe(Scope.provide(adapter));
                yield* Effect.promise(() =>
                    transport.fetch("https://stack.example/api?t=one", {
                        headers: { traceparent: "ambient" },
                    })
                );
                for (const url of [
                    "https://stack.example:8443/api",
                    "http://stack.example/api",
                    "https://other.example/api",
                    "https://stack.example//bad",
                    "https://stack.example/api#bad",
                ]) {
                    yield* Effect.promise(() =>
                        expect(transport.fetch(url)).rejects.toMatchObject({ kind: "Forbidden" })
                    );
                }
                for (const url of [
                    "https://stack.example/stream",
                    "wss://a@stack.example/stream",
                    "wss://other.example/stream",
                    "ws://stack.example/stream",
                    "wss://stack.example//bad",
                    "wss://stack.example/stream#fragment",
                ]) {
                    expect((yield* Effect.flip(transport.openWebSocket(url))).kind).toBe("Forbidden");
                }
                yield* Effect.promise(() =>
                    expect(transport.fetch("https://a@stack.example/api")).rejects.toMatchObject({
                        kind: "InvalidRequest",
                        message: "Invalid HTTP request.",
                    })
                );
                const dial = transport.openWebSocket("wss://stack.example/stream?k=v");
                yield* Effect.scoped(dial);
                expect(active).toBe(0);
                yield* dial;
                expect(active).toBe(1);
                yield* Scope.close(adapter, Exit.void);
                expect(active).toBe(0);
                expect((yield* Effect.flip(dial)).kind).toBe("Unavailable");
                expect(endpoints).toEqual(["/api?t=one", "/stream?k=v", "/stream?k=v"]);
            })
        )
    );
});
