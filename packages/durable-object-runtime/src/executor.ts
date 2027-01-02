import { ExecutionError, type Executor, type Executable } from "@party-stack/runtime";
import { Effect, FiberSet, Scope, Exit, Stream } from "effect";
import type { WorkerEntrypoint, RpcTarget } from "cloudflare:workers";

type Port = (message: string, upload?: ReadableStream<Uint8Array>) => Promise<string | Response | null>;
declare class Channel extends RpcTarget {
    pull(): Promise<string | false | null>;
    close(): Promise<void>;
}
declare class Entry extends WorkerEntrypoint {
    stream(name: string, input: string, dispatch: Port): Promise<Channel | null>;
    inspect(): Promise<string>;
    invoke(name: string, input: string, dispatch: Port): Promise<string | null>;
}

// The worker receives a single RPC callback. In particular, it never sees the
// loader, its env, host bindings or the host's default outbound service.
const bootstrap = `
import { WorkerEntrypoint, RpcTarget } from "cloudflare:workers";
import * as mod from "./code.js";
const asPort = dispatch => {
    const bodies=new Set();
    const call=async (message,upload)=>{
        if (typeof message!=="string") throw new Error("Denied");
        const value=await dispatch(message,upload);
        if (value === null) throw new Error("Denied");
        if (value instanceof Response && value.body) {
            for (const response of bodies) if (response.bodyUsed || response.body.locked) bodies.delete(response);
            bodies.add(value);
        }
        return value;
    };
    // A producer can finish while its guest still owns a transferred response.
    // Release idle RPC bodies on both normal completion and early cancellation.
    const close=async()=>{
        await Promise.all(Array.from(bodies,response=>response.body.locked ? undefined : response.body.cancel().catch(()=>{})));
        bodies.clear();
    };
    return {send:call,close};
};
class Channel extends RpcTarget {
    #iterator;
    #dispatch;
    #call;
    constructor(iterator,dispatch,call) {
        super();
        this.#iterator=iterator;
        this.#dispatch=dispatch;
        this.#call=call;
    }
    async pull() {
        try{
            const result=await this.#iterator.next();
            return result.done ? null : typeof result.value==="string" ? result.value : false;
        } catch { return false; }
    }
    async close(){
        try { await this.#iterator.return?.(); }
        catch {} finally {await this.#call.close();this[Symbol.dispose]();}
    }
    [Symbol.dispose](){
        this.#dispatch?.[Symbol.dispose]();
        this.#dispatch=undefined;
    }
}
export default class Entry extends WorkerEntrypoint {
    async stream(name,input,dispatch){
        if(!Object.hasOwn(mod,name) || typeof mod[name]!=="function") return null;
        const scoped=dispatch.dup();
        const call=asPort(scoped);
        try {
            const iterable=await mod[name](input,call.send);
            return new Channel(iterable[Symbol.asyncIterator](),scoped,call);
        } catch { await call.close();scoped[Symbol.dispose]();return null; }
    }
    inspect() {
        return JSON.stringify(Object.keys(mod).filter(name => typeof mod[name] === "function"));
    }
    async invoke(name, input, dispatch) {
        const call=asPort(dispatch);
        try {
            if (!Object.hasOwn(mod, name) || typeof mod[name] !== "function") return null;
            const result = await mod[name](input,call.send);
            return typeof result === "string" ? result : null;
        } catch { return null; } finally {await call.close();}
    }
}`;

export interface WorkerExecutorOptions {
    readonly loader: WorkerLoader;
    readonly compatibilityDate: string;
    readonly cpuMs?: number;
    /** Time to open or close a call and to run a finite function. Waiting for
     * the next event can legitimately take much longer, e.g. an idle watch. */
    readonly timeoutMs?: number;
    /** Per finite invocation, or per delivered stream item. Also bounds all
     * outstanding calls and unread HTTP responses across the stream. */
    readonly maxCalls?: number;
    readonly maxBytes?: number;
}

const error = (reason: ExecutionError["reason"]) => new ExecutionError({ reason });

/** The loader is supplied by the host. Never cache an isolate across actors.
 * A platform can impose lower limits than the installation's Workers plan. */
export function workerExecutor({
    loader,
    compatibilityDate,
    cpuMs = 100,
    timeoutMs = 15000,
    maxCalls = 32,
    maxBytes = 1024 * 1024,
}: WorkerExecutorOptions): Executor {
    if (![cpuMs, timeoutMs, maxCalls, maxBytes].every((v) => Number.isSafeInteger(v) && v > 0))
        throw new TypeError("Expected positive execution limits.");
    const valid = (value: unknown): value is string =>
        typeof value === "string" &&
        value.length <= maxBytes &&
        new TextEncoder().encode(value).byteLength <= maxBytes;
    const entry = (code: Executable) => {
        if (code.kind !== "javascript") throw new TypeError("Unsupported execution format.");
        return loader
            .load({
                compatibilityDate,
                mainModule: "main.js",
                modules: { ...code.modules, "main.js": bootstrap, "code.js": code.source },
                globalOutbound: null,
                limits: { cpuMs, subRequests: maxCalls },
            })
            .getEntrypoint<Entry>();
    };
    const bounded = <A>(work: Effect.Effect<A, ExecutionError>) =>
        work.pipe(
            Effect.timeout(timeoutMs),
            Effect.catchTag("TimeoutError", () => Effect.fail(error("LimitExceeded")))
        );
    const portFor = Effect.fnUntraced(function* (input: string, dispatch: Parameters<Executor["invoke"]>[3]) {
        if (!valid(input)) return yield* error("LimitExceeded");
        const lifetime = yield* Scope.fork(yield* Effect.scope);
        const run = yield* FiberSet.makeRuntimePromise().pipe(Scope.provide(lifetime));
        let remaining = maxCalls;
        let running = 0;
        let active = true;
        const readers = new Set<ReadableStreamDefaultReader<Uint8Array>>();
        const close = Effect.suspend(() => {
            active = false;
            for (const reader of readers) void reader.cancel().catch(() => {});
            readers.clear();
            return Scope.close(lifetime, Exit.void);
        });
        yield* Effect.addFinalizer(() => close);
        const boundBody = (source: ReadableStream<Uint8Array>) => {
            const reader = source.getReader();
            readers.add(reader);
            // RPC transfers byte streams. Keep the original reader here so
            // closing the invocation also cancels a partially read response.
            let bytes = 0;
            return new ReadableStream<Uint8Array>({
                type: "bytes",
                async pull(sink) {
                    try {
                        // A valid generic stream can contain empty chunks, e.g.
                        // when skipping the prefix of a range. A byte stream rejects them.
                        let chunk = await reader.read();
                        while (
                            active &&
                            !chunk.done &&
                            chunk.value instanceof Uint8Array &&
                            !chunk.value.byteLength
                        ) {
                            chunk = await reader.read();
                        }
                        if (chunk.done) {
                            readers.delete(reader);
                            sink.close();
                            return;
                        }
                        bytes += chunk.value.byteLength;
                        if (!(chunk.value instanceof Uint8Array) || !active || bytes > maxBytes)
                            throw new Error();
                        sink.enqueue(chunk.value.slice());
                    } catch {
                        readers.delete(reader);
                        void reader.cancel().catch(() => {});
                        sink.error(new Error("Body unavailable."));
                    }
                },
                cancel() {
                    readers.delete(reader);
                    return reader.cancel().catch(() => {});
                },
            });
        };
        const call: Port = async (message, upload) => {
            if (
                !active ||
                !dispatch ||
                --remaining < 0 ||
                running + readers.size >= maxCalls ||
                !valid(message) ||
                (upload !== undefined && !(upload instanceof ReadableStream))
            ) {
                if (upload instanceof ReadableStream) void upload.cancel().catch(() => {});
                return null;
            }
            running++;
            let body: ReadableStream<Uint8Array> | undefined;
            try {
                body = upload && boundBody(upload);
                const value = await run(Effect.suspend(() => dispatch(message, body)));
                if (typeof value === "string") return active && valid(value) ? value : null;
                if (!active || !valid(JSON.stringify(Object.fromEntries(value.headers)))) {
                    void value.body?.cancel().catch(() => {});
                    return null;
                }
                const { headers, status } = value;
                if (!value.body) return new Response(null, { headers, status });
                return new Response(boundBody(value.body), { headers, status });
            } catch {
                return null;
            } finally {
                if (body && !body.locked) void body.cancel().catch(() => {});
                running--;
            }
        };
        // A long-lived watch keeps its port and grant. Only the consumer
        // accepting an item refills the budget. Concurrent calls remain counted.
        const delivered = () => {
            remaining = maxCalls;
        };
        return { call, close, delivered };
    });
    const rpc = <T>(operation: () => PromiseLike<T>) =>
        bounded(
            Effect.tryPromise({
                try: operation,
                catch: () => error("Failed"),
            })
        );
    const check = (value: unknown) =>
        typeof value !== "string"
            ? Effect.fail(error("Failed"))
            : valid(value)
              ? Effect.succeed(value)
              : Effect.fail(error("LimitExceeded"));
    return {
        inspect: (code) =>
            bounded(
                Effect.tryPromise({
                    try: async () => {
                        const result = await entry(code).inspect();
                        if (!valid(result)) throw new TypeError();
                        const names: unknown = JSON.parse(result);
                        if (!Array.isArray(names) || !names.every((n) => typeof n === "string"))
                            throw new TypeError();
                        return names;
                    },
                    catch: () => error("InvalidModule"),
                })
            ),
        invoke: (code, name, input, dispatch) =>
            Effect.scoped(
                Effect.gen(function* () {
                    const port = yield* portFor(input, dispatch);
                    const result = yield* rpc(() => entry(code).invoke(name, input, port.call));
                    return yield* check(result);
                })
            ),
        stream: (code, name, input, dispatch) =>
            Stream.unwrap(
                Effect.gen(function* () {
                    const port = yield* portFor(input, dispatch);
                    const channel = yield* Effect.acquireRelease(
                        rpc(() => entry(code).stream(name, input, port.call)),
                        (remote) =>
                            remote
                                ? port.close.pipe(
                                      Effect.andThen(Effect.ignore(rpc(() => remote.close()))),
                                      Effect.ensuring(Effect.sync(() => remote[Symbol.dispose]()))
                                  )
                                : Effect.void,
                        { interruptible: true }
                    );
                    if (!channel) return yield* error("Failed");
                    return Stream.unfold(0, () =>
                        Effect.gen(function* () {
                            const next = yield* Effect.tryPromise({
                                try: async () => await channel.pull(),
                                catch: () => error("Failed"),
                            });
                            if (next === null) return undefined;
                            const value = yield* check(next);
                            port.delivered();
                            return [value, 0] as const;
                        })
                    );
                })
            ),
    };
}
