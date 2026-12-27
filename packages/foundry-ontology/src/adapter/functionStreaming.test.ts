import { createOntologyReplica } from "@party-stack/ontology";
import { makeOntologyServer } from "@party-stack/ontology-server";
import { schema as s } from "@party-stack/ontology-spec";
import { localClient } from "@party-stack/ontology/local";
import { Effect, Stream } from "effect";
import { expect, test, expectTypeOf } from "vite-plus/test";
import { makeFoundryBackend } from "../index.js";
import type { ConnectionEgress } from "@party-stack/connect";
import type { BackendError } from "@party-stack/ontology-backend";

const parameters = { prompt: s.string() };
const ir = s.ontology({
    functions: {
        answer: s.functionSignature({ parameters, returnType: s.stream(s.string()) }),
        lines: s.functionSignature({ parameters, returnType: s.stream(s.list(s.string())) }),
        all: s.functionSignature({ parameters, returnType: s.list(s.string()) }),
    },
});
function open(fetch: ConnectionEgress["fetch"], throughServer = false) {
    const backend = makeFoundryBackend({
        ir,
        context: {},
        baseUrl: "https://foundry.example",
        ontologyId: "ontology",
        watch: false,
        egress: { fetch, createWebSocket: () => Effect.die("Unexpected socket") },
    });
    return createOntologyReplica<typeof ir.Type>(
        throughServer
            ? {
                  client: localClient(
                      Effect.flatMap(backend, (backend) =>
                          makeOntologyServer({
                              kind: "proxy",
                              ir,
                              backend,
                              dangerouslyAllowInternalAccess: true,
                              enableRealtime: true,
                          })
                      )
                  ),
              }
            : { ir, backend }
    );
}
const event = (value: unknown) => "data: " + JSON.stringify({ type: "data", value }) + "\r\n\r\n";
const headers = { "content-type": "text/event-stream" };
const input = { prompt: "Tell me a story" };
test.each([false, true])(
    "typed streamed functions exercise the actual Functions SDK, RPC=%s",
    async (throughServer) => {
        const calls: Request[] = [];
        const app = await open(
            (url, init) =>
                Effect.sync(() => {
                    const request = new Request(url, init);
                    calls.push(request);
                    if (request.url.endsWith("/all/execute")) return Response.json({ value: ["a", "b"] });
                    const events = request.url.includes("/lines/")
                        ? event([["one", "two"], ["three"]])
                        : event(["a", "hé"]) + event(["👋"]);
                    const bytes = new TextEncoder().encode(events);
                    const body = new ReadableStream<Uint8Array>({
                        start(controller) {
                            for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
                            controller.close();
                        },
                    });
                    return new Response(body, { headers });
                }),
            throughServer
        );
        try {
            const typed = app.effect.functions.answer(input);
            expectTypeOf(typed).toEqualTypeOf<Stream.Stream<string, BackendError>>();
            expect(calls).toHaveLength(0);
            expect(await Effect.runPromise(Stream.runCollect(typed))).toEqual(["a", "hé", "👋"]);
            const [request] = calls;
            expect(request!.url).toBe(
                "https://foundry.example/api/v2/functions/queries/answer/streamingExecute?preview=true"
            );
            expect(request!.method).toBe("POST");
            expect(await request!.json()).toEqual({ ontology: "ontology", parameters: input });
            const lines = app.functions.lines(input);
            expectTypeOf(lines).toEqualTypeOf<AsyncIterable<string[]>>();
            const batches: string[][] = [];
            for await (const values of lines) batches.push(values);
            expect(batches).toEqual([["one", "two"], ["three"]]);
            expect(await app.functions.all(input)).toEqual(["a", "b"]);
            expect(calls).toHaveLength(3);
        } finally {
            await app.cleanup();
        }
    }
);
test("early exit cancels a response while the next batch is still pending", async () => {
    let cancelled = false;
    let signal: AbortSignal | undefined;
    const app = await open((url, init) =>
        Effect.sync(() => {
            signal = new Request(url, init).signal;
            return new Response(
                new ReadableStream<Uint8Array>({
                    start(controller) {
                        controller.enqueue(new TextEncoder().encode(event(["first", "extra"])));
                    },
                    cancel() {
                        cancelled = true;
                    },
                }),
                { headers }
            );
        })
    );
    try {
        const received: string[] = [];
        for await (const value of app.functions.answer(input)) {
            received.push(value);
            break;
        }
        expect(received).toEqual(["first"]);
        expect(signal?.aborted).toBe(true);
        await expect.poll(() => cancelled).toBe(true);
    } finally {
        await app.cleanup();
    }
});
test.each([
    'data: {"type":"error","errorCode":"INVALID_ARGUMENT","errorName":"QueryRuntimeError","errorDescription":"private detail","errorInstanceId":"uid","parameters":{}}\n\n',
    'data: {"type":"data","value":[{}]}\n\n',
    'data: {"type":"future"}\n\n',
    "data: INVALID\n\n",
])("preserves the prefix then fails the call on malformed output or an SSE error %#", async (bad) => {
    let calls = 0;
    const app = await open(() =>
        Effect.sync(() => {
            calls++;
            return new Response(event(["first"]) + bad + event(["never"]), { headers });
        })
    );
    try {
        const seen: string[] = [];
        let error: unknown;
        try {
            for await (const value of app.functions.answer(input)) seen.push(value);
        } catch (e) {
            error = e;
        }
        expect(error).toMatchObject({ _tag: "BackendError" });
        expect(String(error)).not.toContain("private detail");
        expect(seen).toEqual(["first"]);
        expect(calls).toBe(1);
    } finally {
        await app.cleanup();
    }
});

test.each([false, true])("an aborted call never acquires its backend, RPC=%s", async (throughServer) => {
    let calls = 0;
    const app = await open(
        () =>
            Effect.sync(() => {
                calls++;
                return new Response(event(["late"]), { headers });
            }),
        throughServer
    );
    try {
        const iterator = app.functions.answer(input, { signal: AbortSignal.abort() })[Symbol.asyncIterator]();
        await expect(iterator.next()).rejects.toBeDefined();
        expect(calls).toBe(0);
    } finally {
        await app.cleanup();
    }
});

test.each([
    ["abort", false],
    ["cleanup", false],
    ["abort", true],
    ["cleanup", true],
] as const)(
    "%s cancels a blocked pull and releases the remote iterator, RPC=%s",
    async (mode, throughServer) => {
        const controller = new AbortController();
        let released = 0;
        const app = await open(
            (url, init) =>
                Effect.sync(() => {
                    const { signal } = new Request(url, init);
                    const stream = new ReadableStream<Uint8Array>({
                        start(body) {
                            signal.addEventListener(
                                "abort",
                                () => {
                                    released++;
                                    body.error(signal.reason);
                                },
                                { once: true }
                            );
                            body.enqueue(new TextEncoder().encode(event(["ready"])));
                        },
                    });
                    return new Response(stream, { headers });
                }),
            throughServer
        );
        try {
            const iterator = app.functions
                .answer(input, { signal: controller.signal })
                [Symbol.asyncIterator]();
            expect(await iterator.next()).toMatchObject({ done: false, value: "ready" });
            const pending = iterator.next().then(
                (x) => (x.done ? "end" : "item"),
                () => "failed"
            );
            if (mode === "abort") controller.abort();
            else await app.cleanup();
            expect(await pending).not.toBe("item");
            await expect.poll(() => released).toBe(1);
        } finally {
            controller.abort();
            await app.cleanup();
        }
    },
    4000
);
