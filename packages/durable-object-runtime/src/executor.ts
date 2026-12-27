import { ExecutionError, type Executor, type Executable } from "@party-stack/runtime";
import { Effect, FiberSet, Scope, Exit, Stream } from "effect";
import type { WorkerEntrypoint, RpcTarget } from "cloudflare:workers";

type Port = (message: string) => Promise<string | null>;
declare class Channel extends RpcTarget {
    pull(): Promise<string | false | null>;
    close(): Promise<void>;
}
declare class Entry extends WorkerEntrypoint {
    stream(name: string, input: string, dispatch: Port): Promise<Channel | null>;
    inspect(): Promise<string>;
    invoke(
        name: string,
        input: string,
        dispatch: (message: string) => Promise<string | null>
    ): Promise<string | null>;
}

// The worker receives a single RPC callback. In particular, it never sees the
// loader, its env, host bindings or the host's default outbound service.
const bootstrap = `
import { WorkerEntrypoint, RpcTarget } from "cloudflare:workers";
import * as mod from "./code.js";
const asPort = dispatch => async message => {
    if (typeof message!=="string") throw new Error("Denied");
    const value=await dispatch(message);
    if (value === null) throw new Error("Denied");
    return value;
};
class Channel extends RpcTarget {
    #iterator;
    #dispatch;
    constructor(iterator,dispatch) {
        super();
        this.#iterator=iterator;
        this.#dispatch=dispatch;
    }
    async pull() {
        try{
            const result=await this.#iterator.next();
            return result.done ? null : typeof result.value==="string" ? result.value : false;
        } catch { return false; }
    }
    async close(){
        try { await this.#iterator.return?.(); }
        catch {} finally {this[Symbol.dispose]();}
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
        try {
            const iterable=await mod[name](input,asPort(scoped));
            return new Channel(iterable[Symbol.asyncIterator](),scoped);
        } catch { scoped[Symbol.dispose]();return null; }
    }
    inspect() {
        return JSON.stringify(Object.keys(mod).filter(name => typeof mod[name] === "function"));
    }
    async invoke(name, input, dispatch) {
        try {
            if (!Object.hasOwn(mod, name) || typeof mod[name] !== "function") return null;
            const result = await mod[name](input, asPort(dispatch));
            return typeof result === "string" ? result : null;
        } catch { return null; }
    }
}`;

export interface WorkerExecutorOptions {
    readonly loader: WorkerLoader;
    readonly compatibilityDate: string;
    readonly cpuMs?: number;
    readonly timeoutMs?: number;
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
        let active = true;
        const close = Effect.suspend(() => {
            active = false;
            return Scope.close(lifetime, Exit.void);
        });
        yield* Effect.addFinalizer(() => close);
        const call: Port = async (message) => {
            if (!active || !dispatch || --remaining < 0 || !valid(message)) return null;
            try {
                const value = await run(Effect.suspend(() => dispatch(message)));
                return active && valid(value) ? value : null;
            } catch {
                return null;
            }
        };
        return { call, close };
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
                            const next = yield* rpc<string | false | null>(() => channel.pull());
                            if (next === null) return undefined;
                            return [yield* check(next), 0] as const;
                        })
                    );
                })
            ),
    };
}
