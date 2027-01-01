import { BackendError, backendErrorStatus } from "@party-stack/ontology-backend";
import { guardSocket, socketChannel } from "@party-stack/ontology-host";
import { checkedIngress, permitsIngress, routeSegments } from "@party-stack/ontology-spec";
import { Effect, Exit, Scope, Stream } from "effect";
import type { EffectWebSocketChannel, IngressReference } from "@party-stack/ontology-spec";

/** The web server supplies transport facts. Neither country nor the upgrade
 * implementation is taken from an untrusted request header. */
export interface IngressTransport {
    readonly country?: string;
    readonly acceptWebSocket?: () => { readonly response: Response; readonly socket: WebSocket };
}
type Conversation = (
    socket: EffectWebSocketChannel<BackendError>
) => Effect.Effect<void, BackendError, Scope.Scope>;
interface Upgrade {
    readonly run: Conversation;
}
export interface IngressContext {
    readonly params: Readonly<Record<string, string>>;
    readonly country?: string;
    /** Accept only after the handler has authenticated this request. */
    readonly upgrade: (run: Conversation) => Upgrade;
}
export type Reply = Response | Upgrade;
/** A dynamic publication is read as the publisher. The handler still
 * authenticates the visitor independently of this permission to listen. */
export type Publication =
    | IngressReference
    | Effect.Effect<IngressReference | undefined, BackendError, Scope.Scope>;
export interface IngressHandler {
    readonly publication?: Publication;
    readonly fetch: (
        request: Request,
        context: IngressContext
    ) => Reply | Promise<Reply> | Effect.Effect<Reply, BackendError | Response, Scope.Scope>;
}
export interface Mount {
    readonly endpoints: readonly (IngressHandler & {
        readonly path: string;
        readonly method: string;
        readonly stream?: "webSocket" | "ndjson";
    })[];
}
export interface Site {
    readonly [prefix: string]: IngressHandler | Mount | Site;
}
export const headers = {
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
};
export const error = (status: number) => new Response(null, { status, headers });
const denied = () =>
    new BackendError({
        operation: "ingress",
        kind: "Forbidden",
        message: "The publication is unavailable.",
        retryable: false,
    });
const unavailable = () =>
    new BackendError({
        operation: "ingress",
        kind: "Unavailable",
        message: "HTTP transport unavailable.",
        retryable: false,
    });
type Entry = IngressHandler & { readonly method?: string; readonly stream?: "webSocket" | "ndjson" };
interface Path {
    readonly literals: Map<string, Path>;
    variable?: Path;
    endpoint?: { readonly handler: Entry; readonly pattern: readonly string[] };
}
const branch = (): Path => ({ literals: new Map() });
function routes(root: IngressReference, site: Site) {
    const tree = branch();
    const register = (path: string, entry: Entry) => {
        const pattern = routeSegments(path || "/");
        let node = tree;
        for (const part of pattern) {
            if (part.startsWith(":")) node = node.variable ??= branch();
            else {
                if (!node.literals.has(part)) node.literals.set(part, branch());
                node = node.literals.get(part)!;
            }
        }
        if (node.endpoint) throw new TypeError("Duplicate HTTP endpoint " + path + ".");
        if (entry.publication !== undefined && !Effect.isEffect(entry.publication)) {
            const grant = checkedIngress(entry.publication);
            if (!permitsIngress(root, grant)) throw new TypeError("Publication exceeds listener authority.");
            entry = { ...entry, publication: grant };
        }
        node.endpoint = { handler: Object.freeze({ ...entry }), pattern };
    };
    const visit = (entries: Site, prefix: string) => {
        for (const [key, entry] of Object.entries(entries)) {
            routeSegments(key);
            const path = prefix + (key === "/" ? "" : key);
            if ("fetch" in entry && typeof entry.fetch === "function")
                register(path, entry as IngressHandler);
            else if ("endpoints" in entry && Array.isArray(entry.endpoints)) {
                for (const endpoint of (entry as Mount).endpoints) {
                    routeSegments(endpoint.path);
                    register(path + (endpoint.path === "/" ? "" : endpoint.path), endpoint);
                }
            } else visit(entry as Site, path);
        }
    };
    visit(site, root.pathPrefix.replace(/\/$/, ""));
    return (path: string) => {
        const parts = path === "/" ? [] : path.split("/").slice(1);
        let node: Path | undefined = tree;
        for (const part of parts) {
            if (!part) return;
            // A literal wins even if its binding later denies access. Never
            // retry under a less specific handler after a denial.
            node = node.literals.get(part) ?? node.variable;
            if (!node) return;
        }
        if (!node.endpoint) return;
        const { handler, pattern } = node.endpoint;
        const params = Object.create(null) as Record<string, string>;
        for (const [i, part] of pattern.entries()) {
            if (!part.startsWith(":")) continue;
            let value: string;
            try {
                value = decodeURIComponent(parts[i]!);
            } catch {
                return;
            }
            if (value === "." || value === ".." || /[\\/%?#\u0000-\u001f\u007f]/u.test(value)) return;
            params[part.slice(1)] = value;
        }
        return { handler, params: Object.freeze(params) };
    };
}

function permitsRequest(
    grant: IngressReference,
    path: string,
    method: string,
    upgrade: boolean,
    country: string | undefined
) {
    const prefix = grant.pathPrefix;
    return (
        (path === prefix || path.startsWith(prefix.endsWith("/") ? prefix : prefix + "/")) &&
        (!grant.countries || (!!country && grant.countries.includes(country))) &&
        (upgrade ? method === "GET" && !!grant.webSocket : grant.methods.some((m) => m === method))
    );
}
const disconnected = (signal: AbortSignal, socket?: WebSocket) =>
    Effect.callback<void>((resume) => {
        const stop = () => resume(Effect.void);
        if (signal.aborted || (socket && socket.readyState >= 2)) return stop();
        signal.addEventListener("abort", stop);
        socket?.addEventListener("close", stop);
        socket?.addEventListener("error", stop);
        return Effect.sync(() => {
            signal.removeEventListener("abort", stop);
            socket?.removeEventListener("close", stop);
            socket?.removeEventListener("error", stop);
        });
    });
const fetchResponse = (entry: Entry, request: Request, context: IngressContext) =>
    Effect.suspend(() => {
        const response = entry.fetch(request, context);
        return Effect.isEffect(response)
            ? response
            : response instanceof Promise
              ? Effect.tryPromise({ try: () => response, catch: unavailable })
              : Effect.succeed(response);
    });

/** The listener owns outstanding calls until a body finishes, a peer leaves
 * or the listener closes. A module description never starts a listener. */
export function serve(permission: IngressReference, site: Site) {
    const root = checkedIngress(permission);
    const lookup = routes(root, site);
    return Effect.gen(function* () {
        const listener = yield* Effect.scope;
        const running = new AbortController();
        yield* Effect.addFinalizer(() => Effect.sync(() => running.abort()));
        return (request: Request, transport: IngressTransport = {}) =>
            Effect.gen(function* () {
                if (running.signal.aborted || request.signal.aborted) return error(503);
                const url = new URL(request.url);
                if (
                    url.origin !== root.origin ||
                    url.hash ||
                    url.username ||
                    url.password ||
                    request.url.length > 16384
                )
                    return error(400);
                const route = lookup(url.pathname);
                if (!route) return error(404);
                const { handler, params } = route;
                const header = request.headers.get("upgrade");
                const upgrade = header !== null;
                if (upgrade && header.toLowerCase() !== "websocket") return error(400);
                if (handler.method && handler.method !== request.method) return error(405);
                if (handler.method && upgrade !== (handler.stream === "webSocket")) return error(426);
                if (upgrade || (request.method !== "GET" && request.method !== "HEAD")) {
                    const source = request.headers.get("origin");
                    if (source !== null && source !== root.origin) return error(403);
                }
                const { country, acceptWebSocket } = transport;
                const allows = (grant: IngressReference) =>
                    permitsRequest(grant, url.pathname, request.method, upgrade, country);
                if (!allows(root)) return error(403);
                const { publication } = handler;
                const check =
                    publication === undefined
                        ? Effect.void
                        : Effect.scoped(
                              Effect.gen(function* () {
                                  const value = Effect.isEffect(publication)
                                      ? yield* publication
                                      : publication;
                                  const grant = yield* Effect.try({
                                      try: () => checkedIngress(value),
                                      catch: denied,
                                  });
                                  if (!permitsIngress(root, grant) || !allows(grant)) return yield* denied();
                              })
                          ).pipe(Effect.mapError(denied));
                const scope = yield* Scope.fork(listener);
                const close = Scope.close(scope, Exit.void);
                const stop = new AbortController();
                yield* Scope.addFinalizer(
                    scope,
                    Effect.sync(() => stop.abort())
                );
                const signal = AbortSignal.any([request.signal, stop.signal]);
                // Include publication lookups in the request lifetime. A client
                // can leave before the handler starts or during the second
                // check immediately before an upgrade.
                const connected = <A, E, R>(work: Effect.Effect<A, E, R>) =>
                    Effect.raceFirst(
                        work,
                        disconnected(signal).pipe(Effect.andThen(() => Effect.fail(unavailable())))
                    );
                const active = Effect.suspend(() =>
                    signal.aborted ? Effect.fail(unavailable()) : Effect.void
                );
                let transferred = false;
                return yield* Effect.gen(function* () {
                    const result = yield* connected(
                        check.pipe(
                            Effect.andThen(active),
                            Effect.andThen(
                                fetchResponse(handler, request, {
                                    params,
                                    ...(country && { country }),
                                    upgrade: (run) => ({ run }),
                                })
                            )
                        )
                    );
                    if (result instanceof Response) {
                        if (result.status === 101) return error(403);
                        if (!result.body || (handler.method && !handler.stream)) return result;
                        // Keep the authenticated view alive for a streaming response.
                        // A revoked publication cannot deliver the next chunk.
                        const bytes = Stream.fromReadableStream({
                            evaluate: () => result.body!,
                            onError: unavailable,
                        }).pipe(
                            Stream.rechunk(1),
                            Stream.tap(() => check),
                            Stream.ensuring(close)
                        );
                        const body = Stream.toReadableStreamWith(
                            bytes,
                            yield* Effect.context<Scope.Scope>(),
                            { signal, strategy: { highWaterMark: 0 } }
                        );
                        const reply = new Response(body, {
                            status: result.status,
                            statusText: result.statusText,
                            headers: result.headers,
                        });
                        transferred = true;
                        return reply;
                    }
                    if (!upgrade || !acceptWebSocket) return error(426);
                    yield* connected(check);
                    yield* active;
                    const { response, socket } = yield* Effect.try({
                        try: acceptWebSocket,
                        catch: unavailable,
                    });
                    const channel = yield* socketChannel(socket, signal);
                    if (response.status !== 101) return error(502);
                    const guarded = guardSocket(channel, (work) => Effect.andThen(check, work));
                    const run = Effect.suspend(() => result.run(guarded));
                    yield* Effect.forkIn(
                        Effect.raceFirst(run, disconnected(signal, socket)).pipe(
                            Scope.provide(scope),
                            Effect.ensuring(close)
                        ),
                        listener
                    );
                    transferred = true;
                    return response;
                }).pipe(
                    Scope.provide(scope),
                    Effect.ensuring(Effect.suspend(() => (transferred ? Effect.void : close)))
                );
            }).pipe(
                Effect.catch((e) => Effect.succeed(e instanceof Response ? e : error(backendErrorStatus(e))))
            );
    });
}
