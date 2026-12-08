import { BackendError } from "@party-stack/ontology-backend";
import { Effect, Exit, Option } from "effect";
import { HttpClientRequest } from "effect/http";
import { Socket } from "effect/socket";
import { assert, test } from "vite-plus/test";
import { makeConnectionEgress } from "./makeConnectionEgress.js";

const unused = () => Effect.die("unused");

/** A WebSocket that opens at once, records what is sent, and can be fed messages. */
class FakeWebSocket extends EventTarget {
    readyState = 0;
    readonly sent: Array<string | Uint8Array> = [];
    closedWith: number | undefined;
    constructor(
        readonly url: string,
        readonly protocols: string | string[] | undefined
    ) {
        super();
        queueMicrotask(() => {
            this.readyState = 1;
            this.dispatchEvent(new Event("open"));
        });
    }
    send(data: string | Uint8Array) {
        this.sent.push(data);
    }
    close(code = 1000) {
        this.closedWith = code;
        this.readyState = 3;
        this.dispatchEvent(Object.assign(new Event("close"), { code, reason: "" }));
    }
    receive(data: string) {
        this.dispatchEvent(Object.assign(new Event("message"), { data }));
    }
}

test("the http view sends requests through fetch and returns its responses", () =>
    Effect.runPromise(
        Effect.gen(function* () {
            const seen: Array<{ method: string; url: string; body: string; accept: string | null }> = [];
            const egress = makeConnectionEgress({
                fetch: (input, init) =>
                    Effect.promise(async () => {
                        const request = new Request(input, init);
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
                egress.http.execute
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

test("the http view reports an egress failure as the transport error's cause", () =>
    Effect.runPromise(
        Effect.gen(function* () {
            const failure = new BackendError({
                operation: "egress",
                kind: "Unauthenticated",
                retryable: false,
                message: "Reconnect.",
            });
            const egress = makeConnectionEgress({
                fetch: () => Effect.fail(failure),
                createWebSocket: unused,
            });
            const exit = yield* Effect.exit(egress.http.get("https://service.test"));
            const error = Option.getOrThrow(Exit.findErrorOption(exit));
            assert.strictEqual(error.reason._tag, "TransportError");
            if (error.reason._tag === "TransportError") assert.strictEqual(error.reason.cause, failure);
        })
    ));

test("the socket view reads and writes through createWebSocket and closes it with its scope", () =>
    Effect.runPromise(
        Effect.gen(function* () {
            const opened: Array<FakeWebSocket> = [];
            const egress = makeConnectionEgress({
                fetch: unused,
                createWebSocket: (url, protocols) =>
                    Effect.sync(() => {
                        const webSocket = new FakeWebSocket(String(url), protocols);
                        opened.push(webSocket);
                        return webSocket as unknown as WebSocket;
                    }),
            });
            yield* Effect.scoped(
                Effect.gen(function* () {
                    const socket = yield* egress.socket("wss://service.test/stream", {
                        protocols: ["v1"],
                        disableReconnects: true,
                    });
                    const reader = yield* socket.reader;
                    const writer = yield* socket.writer;
                    const webSocket = opened[0]!;
                    assert.deepStrictEqual(
                        [webSocket.url, webSocket.protocols],
                        ["wss://service.test/stream", ["v1"]]
                    );
                    yield* writer.write("hello");
                    assert.deepStrictEqual(webSocket.sent, ["hello"]);
                    webSocket.receive("world");
                    assert.deepStrictEqual(yield* reader.pull, ["world"]);
                })
            );
            assert.strictEqual(opened[0]?.closedWith, 1000);
        })
    ));

test("the socket view reports an egress failure as the open error's cause", () =>
    Effect.runPromise(
        Effect.gen(function* () {
            const failure = new BackendError({
                operation: "egress",
                kind: "Unauthenticated",
                retryable: false,
                message: "Reconnect.",
            });
            const egress = makeConnectionEgress({
                fetch: unused,
                createWebSocket: () => Effect.fail(failure),
            });
            const exit = yield* Effect.exit(
                Effect.scoped(
                    Effect.flatMap(
                        egress.socket("wss://service.test", { disableReconnects: true }),
                        (socket) => socket.reader
                    )
                )
            );
            const error = Option.getOrThrow(Exit.findErrorOption(exit));
            assert.instanceOf(error, Socket.SocketError);
            assert.strictEqual(error.reason._tag, "SocketOpenError");
            assert.strictEqual((error.reason as Socket.SocketOpenError).cause, failure);
        })
    ));
