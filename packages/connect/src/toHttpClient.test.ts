import { BackendError } from "@party-stack/ontology-backend";
import { Deferred, Effect, Exit, Fiber, Option } from "effect";
import { HttpClientRequest } from "effect/http";
import { assert, test } from "vite-plus/test";
import { toHttpClient } from "./toHttpClient.js";

const unused = () => Effect.die("unused");

test("sends requests through egress and returns its responses", () =>
    Effect.runPromise(
        Effect.gen(function* () {
            const seen: Array<{ method: string; url: string; body: string; accept: string | null }> = [];
            const client = toHttpClient({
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
        })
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
            const client = toHttpClient({
                fetch: () => Effect.fail(failure),
                createWebSocket: unused,
            });
            const exit = yield* Effect.exit(client.get("https://service.test"));
            const error = Option.getOrThrow(Exit.findErrorOption(exit));
            assert.strictEqual(error.reason._tag, "TransportError");
            if (error.reason._tag === "TransportError") assert.strictEqual(error.reason.cause, failure);
        })
    ));

test("interrupting a request interrupts its egress fetch", () =>
    Effect.runPromise(
        Effect.gen(function* () {
            const started = yield* Deferred.make<void>();
            const cancelled = yield* Deferred.make<void>();
            const client = toHttpClient({
                fetch: () =>
                    Deferred.succeed(started, undefined).pipe(
                        Effect.andThen(Effect.never),
                        Effect.onInterrupt(() => Deferred.succeed(cancelled, undefined))
                    ),
                createWebSocket: unused,
            });
            const request = yield* Effect.forkChild(client.get("https://service.test"));
            yield* Deferred.await(started);
            yield* Fiber.interrupt(request);
            yield* Deferred.await(cancelled);
        })
    ));

test("a hosted client only relativizes URLs under the approved origin", () =>
    Effect.runPromise(
        Effect.gen(function* () {
            const paths: string[] = [];
            const client = toHttpClient({
                origin: "https://service.test",
                client: {
                    fetch: (path, options) =>
                        Effect.sync(() => {
                            paths.push(path);
                            assert.strictEqual(options?.method, "GET");
                            return Response.json([]);
                        }),
                },
            });
            yield* client.get("https://service.test/contacts?q=ada");
            for (const url of [
                "https://service.test.evil.test/items",
                "https://service.test:8080/items",
                "http://service.test/items",
                "https://user@service.test/items",
            ]) {
                assert.isTrue(yield* Effect.isFailure(client.get(url)));
            }
            assert.deepStrictEqual(paths, ["/contacts?q=ada"]);
        })
    ));
