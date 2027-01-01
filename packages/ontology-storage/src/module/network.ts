import {
    httpMethods,
    type WebSocketMessage,
    type EgressRequest,
    type EffectEgressClient,
    type EffectWebSocketChannel,
    type EgressClient,
    type WebSocketChannel,
} from "@party-stack/ontology-spec";
import { SourcedEgressReference } from "@party-stack/ontology-spec/effect";
import { Effect, Exit, Schema, Scope } from "effect";

// The executor port is a string protocol. Keep arbitrary binary frames
// unambiguous with respect to text, including the empty string.
const frame = Schema.Union([Schema.String, Schema.Struct({ binary: Schema.Uint8ArrayFromBase64 })]);
const encode = Schema.encodeSync(frame);
const encodeFrame = (value: WebSocketMessage) =>
    encode(typeof value === "string" ? value : { binary: value });
const decodeFrame = (value: typeof frame.Type): WebSocketMessage =>
    typeof value === "string" ? value : value.binary;

const port = Schema.Int;
/** The operation wire carries selectors and frame data. Credentials and
 * transports remain with the host. Uploads travel as a separate stream. */
export const networkCommand = Schema.Union([
    Schema.Struct({ kind: Schema.Literal("check"), handle: port }),
    Schema.Struct({ kind: Schema.Literal("socket"), handle: port, path: Schema.String }),
    Schema.Struct({ kind: Schema.Literal("send"), socket: port, data: frame }),
    Schema.Struct({ kind: Schema.Literal("receive"), socket: port }),
    Schema.Struct({ kind: Schema.Literal("close"), socket: port }),
    Schema.Struct({
        kind: Schema.Literal("egress"),
        port,
        slot: Schema.optional(Schema.String),
        reference: Schema.optional(SourcedEgressReference),
    }),
    Schema.Struct({
        kind: Schema.Literal("fetch"),
        handle: port,
        path: Schema.String,
        method: Schema.Literals(httpMethods),
        headers: Schema.Record(Schema.String, Schema.String),
    }),
]);
type Command = typeof networkCommand.Type;
type Open = Extract<Command, { kind: "egress" }>;
type Fields = Record<string, unknown>;
export type GuestSend = (message: string, upload?: ReadableStream<Uint8Array>) => Promise<string | Response>;

const incoming = Schema.decodeUnknownSync(frame);
export function guestNetwork(
    call: <A>(value: Fields, upload?: ReadableStream<Uint8Array>) => Promise<A>,
    port: number,
    locate: (ref: unknown) => Fields
) {
    return async (ref: unknown): Promise<EgressClient> => {
        const handle = await call<number>({ kind: "egress", port, ...locate(ref) });
        return {
            check: () => call<void>({ kind: "check", handle }),
            webSocket: async (path: string): Promise<WebSocketChannel> => {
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
                const response = await call<Response>(
                    {
                        kind: "fetch",
                        handle,
                        path,
                        method: init?.method ?? "GET",
                        headers: Object.fromEntries(payload.headers),
                    },
                    payload.body ?? undefined
                );
                if (!(response instanceof Response)) throw new Error("Expected an HTTP response.");
                return response;
            },
        };
    };
}

/** Per invocation, including long-lived watches. The same budget counts
 * opened ontology views, network clients and live WebSockets. */
export function networkPort<E>(
    scope: Scope.Scope,
    denied: () => E,
    open: (request: Open) => Effect.Effect<EffectEgressClient<E>, E, Scope.Scope>
) {
    const remotes: EffectEgressClient<E>[] = [];
    // A long-lived adapter can reopen the same import for each logical watch.
    // Reuse only installation slots. Dynamic references carry their own grant.
    const slots = new Map<string, number>();
    // Handles are local to this invocation and never reused. Closing a socket
    // releases its native transport even if the owning stream stays open.
    const sockets = new Map<number, { peer: EffectWebSocketChannel<E>; lifetime: Scope.Closeable }>();
    let nextSocket = 0;
    // Unlike the per-pull callback budget, retained capabilities occupy
    // capacity until their scope closes. Reserve before suspending.
    let handles = 0;
    const retain = <A, F, R>(open: Effect.Effect<A, F, R>) =>
        Effect.suspend<A, F | E, R>(() => {
            if (handles >= 64) return Effect.fail(denied());
            handles++;
            return open.pipe(
                Effect.onError(() =>
                    Effect.sync(() => {
                        handles--;
                    })
                )
            );
        });

    const dispatch = Effect.fnUntraced(function* (request: Command, body?: ReadableStream<Uint8Array>) {
        if (body && request.kind !== "fetch") return yield* Effect.fail(denied());
        if (request.kind === "socket") {
            const remote = remotes[request.handle];
            if (!remote) return yield* Effect.fail(denied());
            const lifetime = yield* Scope.fork(scope);
            const peer = yield* retain(remote.webSocket(request.path)).pipe(
                Scope.provide(lifetime),
                Effect.onError(() => Scope.close(lifetime, Exit.void))
            );
            const id = nextSocket++;
            sockets.set(id, { peer, lifetime });
            return id;
        }
        if ("socket" in request) {
            const opened = sockets.get(request.socket);
            if (request.kind === "close") {
                if (opened) {
                    sockets.delete(request.socket);
                    handles--;
                    yield* Scope.close(opened.lifetime, Exit.void);
                }
                return;
            }
            if (!opened) return yield* Effect.fail(denied());
            if (request.kind === "send") return yield* opened.peer.send(decodeFrame(request.data));
            const data = yield* opened.peer.receive();
            return data === null ? null : encodeFrame(data);
        }
        if (request.kind === "check") {
            const remote = remotes[request.handle];
            if (!remote) return yield* Effect.fail(denied());
            return yield* remote.check;
        }
        if (request.kind === "fetch") {
            const remote = remotes[request.handle];
            if (!remote) return yield* Effect.fail(denied());
            const { method, headers, path } = request;
            return yield* remote.fetch(path, { method, headers, body });
        }

        if (request.slot !== undefined && (request.port !== 0 || request.reference !== undefined))
            return yield* Effect.fail(denied());
        const slot = request.slot;
        const known = slot === undefined ? undefined : slots.get(slot);
        if (known !== undefined) {
            yield* remotes[known]!.check;
            return known;
        }
        const remote = yield* retain(open(request));
        const index = remotes.push(remote) - 1;
        if (slot !== undefined) slots.set(slot, index);
        return index;
    });
    return { dispatch, retain };
}
