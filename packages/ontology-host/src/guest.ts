/** Runs inside a fresh isolate. Host-side checks must still validate every
 * message. The guest can replace this entire module. */
import { compileQuery, isTypedQuery } from "@party-stack/ontology-spec/query";
import { Table } from "@party-stack/ontology-storage/tables";
import { Effect, type Scope } from "effect";
import type { OntologyBackendService } from "@party-stack/ontology-backend";
import type { EgressRequest, QueryDocument } from "@party-stack/ontology-spec";

type Values = Record<string, unknown>;
type Callback = (message: string) => Promise<string>;
type Run = (...args: never[]) => unknown;
const wire = Table.make<unknown>({ name: "ontology-worker" });
const finish = (value: unknown) =>
    Effect.isEffect(value)
        ? (value as Effect.Effect<unknown, unknown, Scope.Scope>)
        : Effect.promise(async () => value);
type Remote = { fetch: (path: string, init?: EgressRequest) => Promise<Response> };
type Query = (q: unknown, opts?: { inputs?: Values }) => Promise<unknown>;
type Api = {
    query: (...args: Parameters<Query>) => Effect.Effect<unknown, unknown>;
    egress: {
        open: (
            ref: unknown
        ) => Effect.Effect<
            { fetch: (path: string, init?: EgressRequest) => Effect.Effect<Response, unknown> },
            unknown
        >;
    };
};
interface GuestView {
    open: (ref: unknown) => Promise<GuestView>;
    query: Query;
    egress: { open: (ref: unknown) => Promise<Remote> };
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
            | { kind: "query"; document: QueryDocument; options?: Values }
            | { kind: "action"; invocation: Parameters<OntologyBackendService["applyAction"]>[0] }
            | { kind: "function"; name: string; parameters: Values };
    };
    const call = async <A>(value: Values) => wire.decode(await dispatch(wire.encode(value))) as A;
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
        const connect = async (ref: unknown) => {
            const handle = await call<number>({ kind: "egress", port, ...locate(ref) });
            return {
                fetch: async (path: string, init?: EgressRequest) => {
                    if (init?.body !== undefined && init.body !== null && typeof init.body !== "string")
                        throw new Error("Expected a text request body.");
                    if (init?.signal?.aborted) throw new Error("Aborted.");
                    const response = await call<{
                        status: number;
                        headers: Record<string, string>;
                        body: string | null;
                    }>({
                        kind: "fetch",
                        handle,
                        path,
                        method: init?.method ?? "GET",
                        headers: Object.fromEntries(new Headers(init?.headers)),
                        body: init?.body ?? null,
                    });
                    return new Response(
                        response.body === null
                            ? null
                            : Uint8Array.from(atob(response.body), (ch) => ch.charCodeAt(0)),
                        { status: response.status, headers: response.headers }
                    );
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
        fn: { ...base, ontology: { ...root, effect: asEffect(root) } },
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
