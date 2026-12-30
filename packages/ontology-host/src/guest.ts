/** Runs inside a fresh isolate. Host-side checks must still validate every
 * message. The guest can replace this entire module. */
import { compileQuery, isTypedQuery } from "@party-stack/ontology-spec/query";
export { guestAction } from "@party-stack/ontology-storage/module";
import { Table } from "@party-stack/ontology-storage/tables";
import { Effect, Scope, Stream, Schema } from "effect";
import { frame, encodeFrame, decodeFrame } from "./socketFrame.js";
import type { OntologyBackendService } from "@party-stack/ontology-backend";
import type {
    EgressClient,
    EgressRequest,
    EffectEgressClient,
    EffectEgressSocket,
    EgressSocket,
    QueryDocument,
} from "@party-stack/ontology-spec";

type Values = Record<string, unknown>;
type Callback = (message: string) => Promise<string | Response>;
type Run = (...args: never[]) => unknown;
const wire = Table.make<unknown>({ name: "ontology-worker" });
const finish = (value: unknown) =>
    Effect.isEffect(value)
        ? (value as Effect.Effect<unknown, unknown, Scope.Scope>)
        : Effect.promise(async () => value);
const incoming = Schema.decodeUnknownSync(frame);
type Query = (q: unknown, opts?: { inputs?: Values }) => Promise<unknown>;
type Api = {
    query: (...args: Parameters<Query>) => Effect.Effect<unknown, unknown>;
    egress: {
        open: (ref: unknown) => Effect.Effect<EffectEgressClient, unknown>;
    };
};
interface GuestView {
    open: (ref: unknown) => Promise<GuestView>;
    query: Query;
    egress: { open: (ref: unknown) => Promise<EgressClient> };
    effect: Api;
}
interface EffectView extends Api {
    open: (ref: unknown) => Effect.Effect<EffectView, unknown>;
    backend: { query: Api["query"] };
}

function bridge(body: string, dispatch: Callback) {
    const { env, context, parentObject, ontology, operation, parameters } = wire.decode(body) as {
        env: Values;
        context: Values;
        parentObject: unknown;
        ontology: unknown;
        parameters: Values;
        operation:
            | { kind: "watches"; documents: QueryDocument[] }
            | { kind: "watch"; document: QueryDocument }
            | { kind: "query"; document: QueryDocument; options?: Values }
            | { kind: "action"; invocation: Parameters<OntologyBackendService["applyAction"]>[0] }
            | { kind: "function"; name: string; parameters: Values };
    };
    const call = async <A>(value: Values) => {
        const result = await dispatch(wire.encode(value));
        if (typeof result !== "string") throw new Error("Unexpected response.");
        return wire.decode(result) as A;
    };
    const fixed = new Map(Object.entries(env).map(([k, v]) => [v, k]));
    const locate = (ref: unknown) => (fixed.has(ref) ? { slot: fixed.get(ref) } : { reference: ref });
    const view = (port: number): GuestView => {
        const query = async (q: unknown, options?: { inputs?: Values }) => {
            const compiled = isTypedQuery(q) ? compileQuery(q) : undefined;
            const data = await call<Values>({
                kind: "query",
                port,
                document: compiled?.document ?? q,
                inputs: options?.inputs,
            });
            return compiled ? compiled.unwrap(data) : data;
        };
        const open = async (ref: unknown): Promise<GuestView> =>
            view(await call<number>({ kind: "open", port, ...locate(ref) }));
        const connect = async (ref: unknown): Promise<EgressClient> => {
            const handle = await call<number>({ kind: "egress", port, ...locate(ref) });
            return {
                webSocket: async (path: string): Promise<EgressSocket> => {
                    const socket = await call<number>({ kind: "socket", handle, path });
                    return {
                        send: (data) => call<void>({ kind: "send", socket, data: encodeFrame(data) }),
                        receive: async () => {
                            const data = await call<unknown>({ kind: "receive", socket });
                            return data === null ? null : decodeFrame(incoming(data));
                        },
                        close: () => call<void>({ kind: "close", socket }),
                    };
                },
                fetch: async (path: string, init?: EgressRequest) => {
                    if (init?.body !== undefined && init.body !== null && typeof init.body !== "string")
                        throw new Error("Expected a text request body.");
                    if (init?.signal?.aborted) throw new Error("Aborted.");
                    const response = await dispatch(
                        wire.encode({
                            kind: "fetch",
                            handle,
                            path,
                            method: init?.method ?? "GET",
                            headers: Object.fromEntries(new Headers(init?.headers)),
                            body: init?.body ?? null,
                        })
                    );
                    if (typeof response === "string") throw new Error("Expected an HTTP response.");
                    return response;
                },
            };
        };
        const effect = {
            query: (q: unknown, options?: { inputs?: Values }) => Effect.tryPromise(() => query(q, options)),
            egress: {
                open: (ref: unknown) =>
                    Effect.tryPromise(async () => {
                        const client = await connect(ref);
                        return {
                            webSocket: (path: string) =>
                                Effect.acquireRelease(
                                    Effect.tryPromise(() => client.webSocket(path)),
                                    (socket) => Effect.ignore(Effect.tryPromise(() => socket.close())),
                                    { interruptible: true }
                                ).pipe(
                                    Effect.map(
                                        (socket) =>
                                            ({
                                                send: (data) => Effect.tryPromise(() => socket.send(data)),
                                                receive: () => Effect.tryPromise(() => socket.receive()),
                                                close: () => Effect.tryPromise(() => socket.close()),
                                            }) satisfies EffectEgressSocket
                                    )
                                ),
                            fetch: (path: string, init?: EgressRequest) =>
                                Effect.tryPromise(() => client.fetch(path, init)),
                        };
                    }),
            },
        };
        return { open, query, egress: { open: connect }, effect };
    };
    const asEffect = (v: GuestView): EffectView => ({
        ...v.effect,
        open: (ref) => Effect.tryPromise(async () => asEffect(await v.open(ref))),
        backend: { query: v.effect.query },
    });
    const root = view(0);
    const base = { env, context, parentObject };
    return {
        parameters,
        operation,
        fn: { ...base, ontology: { ...root, context, effect: asEffect(root) } },
        adapter: { ...base, ontology, open: asEffect(root).open, egress: root.effect.egress },
    };
}

/** Dual entry points let a release run on an explicitly trusted host or an
 * isolated platform. The host chooses the entry point. */
export function guestFunction(handler: Run) {
    return (input: string, port: Callback) => {
        const { parameters, fn } = bridge(input, port);
        const run = handler as (params: Values, api: unknown) => unknown;
        return Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    return wire.encode(yield* finish(run(parameters, fn)));
                })
            )
        );
    };
}
export function guestAdapter(handler: Run) {
    return (input: string, port: Callback) => {
        const { operation, adapter } = bridge(input, port);
        const create = handler as (
            api: unknown
        ) => Effect.Effect<OntologyBackendService, unknown, Scope.Scope>;
        return Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const backend = yield* create(adapter);
                    switch (operation.kind) {
                        case "watches":
                            // Probe only. Acquiring the registration is a separate scoped effect.
                            return wire.encode(
                                operation.documents.map((doc) => backend.watch?.(doc) !== undefined)
                            );
                        case "query":
                            return wire.encode(yield* backend.query(operation.document, operation.options));
                        case "action":
                            return wire.encode(yield* backend.applyAction(operation.invocation));
                        case "function":
                            return wire.encode(
                                yield* backend.executeFunction(operation.name, operation.parameters)
                            );
                    }
                })
            )
        );
    };
}

// The iterator owns the guest scope. In particular we must not run a scoped
// Effect to completion and then return a stream that borrows its resources.
const outbound = (start: Effect.Effect<Stream.Stream<unknown, unknown>, unknown, Scope.Scope>) =>
    Stream.toAsyncIterable(Stream.unwrap(start).pipe(Stream.map((item) => wire.encode(item))));

export function guestStream(handler: Run) {
    return (input: string, port: Callback) =>
        outbound(
            Effect.gen(function* () {
                const { parameters, fn } = bridge(input, port);
                const result = (handler as (parameters: Values, api: unknown) => unknown)(parameters, fn);
                if (Stream.isStream(result))
                    return (result as Stream.Stream<unknown, unknown, Scope.Scope>).pipe(
                        Stream.provideService(Scope.Scope, yield* Effect.scope)
                    );
                return Stream.fromAsyncIterable(result as AsyncIterable<unknown>, (cause) => cause);
            })
        );
}

export function guestAdapterStream(handler: Run) {
    return (input: string, port: Callback) =>
        outbound(
            Effect.gen(function* () {
                const { operation, adapter } = bridge(input, port);
                const backend = yield* (
                    handler as (api: unknown) => Effect.Effect<OntologyBackendService, unknown, Scope.Scope>
                )(adapter);
                if (operation.kind === "function" && backend.streamFunction)
                    return backend.streamFunction(operation.name, operation.parameters);
                if (operation.kind === "watch") {
                    const acquire = backend.watch?.(operation.document);
                    if (!acquire) return Stream.make("unsupported");
                    const events = yield* acquire;
                    // Registration is complete before yielding readiness. Raw upstream
                    // rows never become the host's query result or enter its cache.
                    return Stream.concat(
                        Stream.make("ready"),
                        events.pipe(Stream.map((event) => (event === "reset" ? "reset" : "invalidate")))
                    );
                }
                return yield* Effect.fail(new Error("Unsupported adapter stream."));
            })
        );
}
