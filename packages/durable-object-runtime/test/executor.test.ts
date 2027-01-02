import { ExecutionError } from "@party-stack/runtime";
import { env } from "cloudflare:workers";
import { Effect, Stream } from "effect";
import { it, expect } from "vite-plus/test";
import { workerExecutor } from "../src/executor.js";

declare global {
    namespace Cloudflare {
        interface Env {
            LOADER: WorkerLoader;
        }
    }
}
const run = Effect.runPromise;
const executor = () => workerExecutor({ loader: env.LOADER, compatibilityDate: "2026-08-27" });
const code = {
    kind: "javascript",
    source: `
let last="empty";
export const version=1;
export async function read(input, call) {
  const before=last;
  last=input;
  return before+":"+await call(input);
}
export async function denied() {
  try { await fetch("https://egress-denied.invalid/path"); return "allowed"; }
  catch(e) { return "blocked"; }
}
export function fail() { throw new Error("private details"); }
export function unexpected() { return {ok:1} }
export async function leave(input, call){
    void call("slow").catch(()=>{});
    await call("ready");
    return "done";
}
export async function twice(input,call){return await call(input)+await call(input)}
`,
} as const;
it("fresh guest state and host-mediated dispatch per invocation", async () => {
    const worker = executor();
    expect(await run(worker.inspect(code))).toEqual([
        "denied",
        "fail",
        "leave",
        "read",
        "twice",
        "unexpected",
    ]);
    const call = (input: string) =>
        run(worker.invoke(code, "read", input, (m) => Effect.succeed(input + "-" + m)));
    expect(await call("alice")).toBe("empty:alice-alice");
    expect(await call("bob")).toBe("empty:bob-bob");
    expect(await Promise.all([call("a"), call("b")])).toEqual(["empty:a-a", "empty:b-b"]);
    expect(await run(worker.invoke(code, "denied", ""))).toBe("blocked");
});
it("guest failures and invalid responses cannot disclose their cause", async () => {
    const worker = executor();
    for (const name of ["fail", "missing", "unexpected", "read"]) {
        const failure = await run(
            Effect.flip(
                worker.invoke(code, name, "", () => Effect.fail(new ExecutionError({ reason: "Denied" })))
            )
        );
        expect(failure.reason).toBe("Failed");
        expect(JSON.stringify(failure)).not.toContain("private details");
    }
    expect(
        (await run(Effect.flip(worker.inspect({ kind: "javascript", source: "export default ???" })))).reason
    ).toBe("InvalidModule");
});
it("closing an invocation interrupts outstanding grants and bounds what they can send", async () => {
    let started = 0;
    let closed = 0;
    const slow = Effect.gen(function* () {
        started++;
        return yield* Effect.never;
    }).pipe(
        Effect.ensuring(
            Effect.sync(() => {
                closed++;
            })
        )
    );
    expect(
        await run(
            executor().invoke(code, "leave", "", (message) =>
                message === "slow" ? slow : Effect.succeed("ok")
            )
        )
    ).toBe("done");
    expect([started, closed]).toEqual([1, 1]);
    const small = workerExecutor({
        loader: env.LOADER,
        compatibilityDate: "2026-08-27",
        maxBytes: 10,
        maxCalls: 1,
        timeoutMs: 150,
    });
    const calls: string[] = [];
    expect(
        (
            await run(
                Effect.flip(
                    small.invoke(code, "twice", "hi", (m) =>
                        Effect.sync(() => {
                            calls.push(m);
                            return m;
                        })
                    )
                )
            )
        ).reason
    ).toBe("Failed");
    expect(calls).toEqual(["hi"]);
    expect((await run(Effect.flip(small.invoke(code, "read", "🕊🕊🕊")))).reason).toBe("LimitExceeded");
    expect((await run(Effect.flip(small.invoke(code, "read", "", () => slow)))).reason).toBe("LimitExceeded");
    expect([started, closed]).toEqual([2, 2]);
});

const streaming = {
    kind: "javascript",
    source: `
    export async function* source(input,call) {
        for(let i=1;i<=4;i++) yield await call(input+i);
    }
    export async function* excess(input,call) {
        yield await call(input);
        yield (await call(input))+(await call(input));
    }
    export async function* broken(input) {
        yield input;
        throw new Error("secret details");
    }
    `,
} as const;
it("grants a bounded callback budget per consumed stream item", async () => {
    const worker = workerExecutor({ loader: env.LOADER, compatibilityDate: "2026-08-27", maxCalls: 1 });
    const calls: string[] = [];
    const stream = (name: string) =>
        Stream.runCollect(
            worker.stream(streaming, name, "x", (m) =>
                Effect.sync(() => {
                    calls.push(m);
                    return m;
                })
            )
        );
    expect(await run(stream("source"))).toEqual(["x1", "x2", "x3", "x4"]);
    expect((await run(Effect.flip(stream("excess")))).reason).toBe("Failed");
    expect(calls).toEqual(["x1", "x2", "x3", "x4", "x", "x"]);
});
it("a stream reads only on demand, releases early and keeps each channel's grants separate", async () => {
    const worker = executor();
    const seen: string[] = [];
    const delivered: string[] = [];
    const read = (prefix: string) =>
        worker.stream(streaming, "source", prefix, (m) =>
            Effect.sync(() => {
                seen.push(m);
                return m;
            })
        );
    await run(
        read("a").pipe(
            Stream.take(2),
            Stream.runForEach((value) =>
                Effect.gen(function* () {
                    delivered.push(value);
                    yield* Effect.sleep(30);
                    expect(seen).toEqual(delivered);
                })
            )
        )
    );
    expect(seen).toEqual(["a1", "a2"]);
    expect(await run(Stream.runCollect(read("b")))).toEqual(["b1", "b2", "b3", "b4"]);
    const frames: string[] = [];
    const result = await run(
        worker.stream(streaming, "broken", "first").pipe(
            Stream.runForEach((v) =>
                Effect.sync(() => {
                    frames.push(v);
                })
            ),
            Effect.flip
        )
    );
    expect(frames).toEqual(["first"]);
    expect(result.reason).toBe("Failed");
});

it("releases an unread RPC response on return and on early stream close", async () => {
    const worker = executor();
    const code = {
        kind: "javascript",
        source: `export async function status(_,call){return String((await call('response')).status)}
        export async function* events(_,call){yield String((await call('response')).status);yield 'unused'}`,
    } as const;
    let cancelled = 0;
    const serve = () =>
        Effect.sync(
            () =>
                new Response(
                    new ReadableStream<Uint8Array>({
                        start(sink) {
                            sink.enqueue(Uint8Array.of(1));
                        },
                        cancel() {
                            cancelled++;
                        },
                    })
                )
        );
    expect(await run(worker.invoke(code, "status", "", serve))).toBe("200");
    expect(cancelled).toBe(1);
    expect(
        await run(worker.stream(code, "events", "", serve).pipe(Stream.take(1), Stream.runCollect))
    ).toEqual(["200"]);
    expect(cancelled).toBe(2);
});

it("dispatch accepts streamed binary bodies and limits the entire upload", async () => {
    const code = {
        kind: "javascript",
        source: `export async function upload(input, send) {
            const body = new ReadableStream({
                type:"bytes",
                start(out) {
                    out.enqueue(Uint8Array.of(0,255));
                    out.enqueue(Uint8Array.of(128,42));
                    out.close();
                }
            });
            return await send(input, body);
        }`,
    } as const;
    const post = (maxBytes: number) =>
        run(
            workerExecutor({ loader: env.LOADER, compatibilityDate: "2026-08-27", maxBytes }).invoke(
                code,
                "upload",
                "ok",
                (name, body) =>
                    Effect.tryPromise({
                        try: async () => {
                            const bytes = new Uint8Array(await new Response(body).arrayBuffer());
                            return bytes.join() === "0,255,128,42" ? name : "no";
                        },
                        catch: () => new ExecutionError({ reason: "Denied" }),
                    })
            )
        );
    expect(await post(4)).toBe("ok");
    await expect(post(3)).rejects.toMatchObject({ reason: "Failed" });
});

it("forwards a response stream with empty chunks across a byte-only RPC", async () => {
    const code = {
        kind: "javascript",
        source: `export async function read(input, send){
      const response=await send(input);
      return (await response.text());
    }`,
    } as const;
    const worker = workerExecutor({ loader: env.LOADER, compatibilityDate: "2026-08-27" });
    const read = (body: string) =>
        run(
            worker.invoke(code, "read", "body", () =>
                Effect.succeed(
                    new Response(
                        new ReadableStream<Uint8Array>({
                            start(sink) {
                                sink.enqueue(new Uint8Array(0));
                                sink.enqueue(new TextEncoder().encode(body));
                                sink.enqueue(new Uint8Array(0));
                                sink.close();
                            },
                        })
                    )
                )
            )
        );
    expect(await read("body")).toBe("body");
    expect(await read("")).toBe("");
});
