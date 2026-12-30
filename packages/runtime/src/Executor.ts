import { Schema, type Effect, type Stream } from "effect";

/** The caller controls the implementation. Deployed code cannot choose the trust boundary.
 * An executor must start each call with an empty global scope, no ambient host
 * services or network and limited CPU and memory. Only the supplied port is callable.
 * Its lifetime ends on return or interruption. Data crossing the port is untrusted. */
export interface Executor {
    /** Check the module and list exported functions without granting access to any resources. */
    readonly inspect: (code: Executable) => Effect.Effect<readonly string[], ExecutionError>;
    readonly invoke: (
        code: Executable,
        name: string,
        input: string,
        /** Only the host interprets messages. Optional uploads and response
         * bodies are pulled on demand and bound to this invocation's lifetime. */
        dispatch?: (
            message: string,
            upload?: ReadableStream<Uint8Array>
        ) => Effect.Effect<string | Response, ExecutionError>
    ) => Effect.Effect<string, ExecutionError>;
    /** Demand drives one pull at a time. Closing the stream releases the guest and its port. */
    readonly stream: (...args: Parameters<Executor["invoke"]>) => Stream.Stream<string, ExecutionError>;
}
export interface Executable {
    readonly kind: "javascript";
    /** Self-contained ES module. Each entry receives input and a single async request function. */
    readonly source: string;
    /** Only host-supplied modules in this in-memory directory are resolvable. */
    readonly modules?: Readonly<Record<string, string | { readonly wasm: Uint8Array<ArrayBuffer> }>>;
}

/** A guest exception may contain private data. Discard its text, stack and cause. */
export class ExecutionError extends Schema.TaggedError<ExecutionError>()("ExecutionError", {
    reason: Schema.Literals(["InvalidModule", "Failed", "LimitExceeded", "Denied"]),
}) {}
