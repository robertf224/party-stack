import { BackendError } from "@party-stack/ontology-backend";
import { Deferred, Effect, Exit, Option, Scope } from "effect";
import { HttpClientRequest } from "effect/http";
import { assert, test } from "vite-plus/test";
import { toHttpClient } from "./toHttpClient.js";

const unused = () => Effect.die("unused");

test("sends requests through egress and returns its responses", () =>
    Effect.runPromise(
        Effect.gen(function* () {
            const seen: Array<{ method: string; url: string; body: string; accept: string | null }> = [];
            const client = yield* toHttpClient({
                fetch: (request: Request) =>
                    Effect.promise(async () => {
                        seen.push({
                            method: request.method,
                            url: request.url,
                            body: await request.text(),
                            accept: request.headers.get("accept"),
                        });
                        return Response.json({ ok: true }, { status: 201 });
                    }),
                createWebSocket: unused,
            });
            const response = yield* HttpClientRequest.post("https://service.test/items", {
                urlParams: { q: "1" },
            }).pipe(
                HttpClientRequest.acceptJson,
                HttpClientRequest.bodyJsonUnsafe({ name: "a" }),
                client.execute
            );
            assert.strictEqual(response.status, 201);
            assert.deepStrictEqual(yield* response.json, { ok: true });
            assert.deepStrictEqual(seen, [
                {
                    method: "POST",
                    url: "https://service.test/items?q=1",
                    body: '{"name":"a"}',
                    accept: "application/json",
                },
            ]);
        }).pipe(Effect.scoped)
    ));

test("reports an egress failure as the transport error's cause", () =>
    Effect.runPromise(
        Effect.gen(function* () {
            const failure = new BackendError({
                operation: "egress",
                kind: "Unauthenticated",
                retryable: false,
                message: "Reconnect.",
            });
            const client = yield* toHttpClient({
                fetch: () => Effect.fail(failure),
                createWebSocket: unused,
            });
            const exit = yield* Effect.exit(client.get("https://service.test"));
            const error = Option.getOrThrow(Exit.findErrorOption(exit));
            assert.strictEqual(error.reason._tag, "TransportError");
            if (error.reason._tag === "TransportError") assert.strictEqual(error.reason.cause, failure);
        }).pipe(Effect.scoped)
    ));

test("cancels requests in flight when its scope closes, and fails later ones", () =>
    Effect.runPromise(
        Effect.gen(function* () {
            const scope = yield* Scope.make();
            const started = yield* Deferred.make<void>();
            const cancelled = yield* Deferred.make<void>();
            const client = yield* toHttpClient({
                fetch: () =>
                    Deferred.succeed(started, undefined).pipe(
                        Effect.andThen(Effect.never),
                        Effect.onInterrupt(() => Deferred.succeed(cancelled, undefined))
                    ),
                createWebSocket: unused,
            }).pipe(Scope.provide(scope));
            const inFlight = yield* Effect.forkChild(Effect.exit(client.get("https://service.test")));
            yield* Deferred.await(started);
            yield* Scope.close(scope, Exit.void);
            yield* Deferred.await(cancelled);
            inFlight;
            const later = yield* Effect.exit(client.get("https://service.test"));
            const error = Option.getOrThrow(Exit.findErrorOption(later));
            assert.strictEqual(error.reason._tag, "TransportError");
            if (error.reason._tag === "TransportError")
                assert.strictEqual((error.reason.cause as BackendError).kind, "Unavailable");
        })
    ));
