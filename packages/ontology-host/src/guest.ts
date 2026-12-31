/** Runs inside a fresh isolate. Host-side checks must still validate every
 * message. The guest can replace this entire module. */
import { objectDocument } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { compileQuery, isTypedQuery } from "@party-stack/ontology-spec/query";
export { guestEgress, guestAction } from "@party-stack/ontology-storage/module";
import { Table } from "@party-stack/ontology-storage/tables";
import { Effect, Scope, Stream, Schema } from "effect";
import { backendFor, discover, type AdapterResult } from "./adapterResult.js";
import { frame, encodeFrame, decodeFrame } from "./socketFrame.js";
import { guestWatches, type WatchCommand } from "./watchGroup.js";
import type { OntologyBackendService } from "@party-stack/ontology-backend";
import type {
    EgressClient,
    EgressRequest,
    EffectEgressClient,
    EffectEgressSocket,
    EgressSocket,
    QueryDocument,
    OntologyIR,
} from "@party-stack/ontology-spec";

type Values = Record<string, unknown>;
type Callback = (message: string, upload?: ReadableStream<Uint8Array>) => Promise<string | Response>;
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
        ontology: OntologyIR;
        parameters: Values;
        operation:
            | { kind: "open"; dynamic: boolean }
            | { kind: "watch" }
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
                check: () => call<void>({ kind: "check", handle }),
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
                    if (init?.signal?.aborted) throw new Error("Aborted.");
                    const payload = new Response(init?.body, { headers: init?.headers });
                    const response = await dispatch(
                        wire.encode({
                            kind: "fetch",
                            handle,
                            path,
                            method: init?.method ?? "GET",
                            headers: Object.fromEntries(payload.headers),
                        }),
                        payload.body ?? undefined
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
                            check: Effect.tryPromise(() => client.check()),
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
        next: Effect.tryPromise(() => call<WatchCommand>({ kind: "nextWatch" })),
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
        const create = handler as (api: unknown) => Effect.Effect<AdapterResult, unknown, Scope.Scope>;
        return Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const source = yield* create(adapter);
                    if (operation.kind === "open") {
                        // Discover and probe once in the same guest activation.
                        // Opening a watch remains a separate scoped operation.
                        const ir = operation.dynamic
                            ? yield* discover(source, adapter.ontology.id!)
                            : adapter.ontology;
                        const backend = yield* backendFor(source, ir);
                        return wire.encode({
                            ...(operation.dynamic && { definition: ir }),
                            maxConcurrentRequests: backend.requestBudget?.concurrency,
                            watches: ir.objectTypes.map(
                                ({ name }) => !!backend.watch?.(objectDocument(objectSubset(name)))
                            ),
                        });
                    }
                    const backend = yield* backendFor(source, adapter.ontology);
                    switch (operation.kind) {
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
                const { operation, adapter, next } = bridge(input, port);
                const result = yield* (
                    handler as (api: unknown) => Effect.Effect<AdapterResult, unknown, Scope.Scope>
                )(adapter);
                const backend = yield* backendFor(result, adapter.ontology);
                if (operation.kind === "function" && backend.streamFunction)
                    return backend.streamFunction(operation.name, operation.parameters);
                if (operation.kind === "watch") return guestWatches(backend, next);
                return yield* Effect.fail(new Error("Unsupported adapter stream."));
            })
        );
}
