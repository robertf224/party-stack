import { egressRequest, egressResponse } from "@party-stack/ontology-backend/egress";
import { Effect, Stream, type Scope } from "effect";
import type { EgressBinding, EgressRequest } from "@party-stack/ontology-spec";

// This module is bundled separately and runs in Foundry's Node runtime. The
// native sources SDK stays in the pinned runtime's dependency layer.
interface SourceApi {
    getSource: (locator: { rid: string }) => Promise<unknown>;
    getHttpsConnection: (source: unknown) => { url: string } | undefined;
    getFetch: (source: unknown) => Promise<typeof globalThis.fetch>;
}

export interface Grant extends EgressBinding {
    readonly rid: string;
    readonly origin: string;
}
type Grants = Readonly<Record<string, Grant>>;
const unavailable = () => {
    throw new Error("This capability is unavailable in a Foundry function.");
};
const denied = () => new Error("The approved HTTPS source could not serve this request.");
function invocation(grants: Grants, api: SourceApi | undefined) {
    const controller = new AbortController();
    const byReference = new Map<object, Grant>();
    const env = Object.freeze(
        Object.fromEntries(
            Object.entries(grants).map(([key, grant]) => {
                const ref = Object.freeze({ egress: key });
                byReference.set(ref, grant);
                return [key, ref];
            })
        )
    );
    const open = async (ref: object) => {
        const grant = byReference.get(ref);
        if (!grant || !api || controller.signal.aborted) throw denied();
        const send = async (path: string, options?: EgressRequest) => {
            try {
                const request = egressRequest(grant.origin, grant, controller.signal, path, options);
                request.signal.throwIfAborted();
                const source = await api.getSource({ rid: grant.rid });
                const config = api.getHttpsConnection(source);
                if (!config || new URL(config.url).origin !== grant.origin) throw denied();
                const fetch = await api.getFetch(source);
                request.signal.throwIfAborted();
                // The sources library ships its own undici. Do not pass a Request
                // from a different implementation across that boundary.
                const response = await fetch(request.url, {
                    method: request.method,
                    headers: Object.fromEntries(request.headers),
                    signal: request.signal,
                    credentials: "omit",
                    redirect: "manual",
                    ...(request.body && { body: request.body, duplex: "half" as const }),
                });
                const value = egressResponse(response);
                if (value) return value;
                await response.body?.cancel();
            } catch {
                // Foundry source errors can contain private destination details.
            }
            throw denied();
        };
        return { fetch: send, webSocket: unavailable };
    };
    const asEffect = (ref: object) =>
        Effect.tryPromise(() => open(ref)).pipe(
            Effect.map((client) => ({
                fetch: (path: string, options?: EgressRequest) =>
                    Effect.tryPromise((signal) =>
                        client.fetch(path, {
                            ...options,
                            signal: options?.signal ? AbortSignal.any([signal, options.signal]) : signal,
                        })
                    ),
                webSocket: unavailable,
            }))
        );
    const session = Object.freeze({});
    const ontology = {
        query: unavailable,
        open: unavailable,
        egress: { open },
        effect: { query: unavailable, open: unavailable, egress: { open: asEffect } },
    };
    return {
        args: { env, user: undefined, session, parentObject: null, ontology },
        close: () => controller.abort(),
    };
}
type Handler = (
    parameters: Record<string, unknown>,
    context: ReturnType<typeof invocation>["args"]
) => unknown;
type Invoke = [handler: Handler, parameters: Record<string, unknown>, grants: Grants, api?: SourceApi];

export async function invoke(...[handler, params, grants, api]: Invoke) {
    const call = invocation(grants, api);
    try {
        const result = handler(params, call.args);
        if (Stream.isStream(result)) throw new Error("Expected a single function result.");
        return Effect.isEffect(result)
            ? await Effect.runPromise(Effect.scoped(result as Effect.Effect<unknown, unknown, Scope.Scope>))
            : await result;
    } finally {
        call.close();
    }
}

export async function* stream(...[handler, params, grants, api]: Invoke) {
    const call = invocation(grants, api);
    try {
        const items = handler(params, call.args);
        if (Stream.isStream(items)) {
            yield* Stream.toAsyncIterable(
                Stream.scoped(items as Stream.Stream<unknown, unknown, Scope.Scope>)
            );
        } else if (typeof items === "object" && items !== null && Symbol.asyncIterator in items) {
            yield* items as AsyncIterable<unknown>;
        } else throw new Error("Expected a streaming function result.");
    } finally {
        call.close();
    }
}
