import { SourcedEgressReference } from "@party-stack/ontology-spec/effect";
import { handleTypes } from "@party-stack/ontology-spec/utils";
import { nodeOntology } from "@party-stack/ontology-storage/module";
import { Effect, Schema, Scope } from "effect";
import { failure, identity } from "./deployments.js";
import { closeNativeSocket, guardSocket, socketChannel } from "./egressSocket.js";
import type { InstanceRequest } from "./binding.js";
import type { BackendError } from "@party-stack/ontology-backend";
import type {
    EgressProvider,
    EgressTarget,
    OpenEgress,
    OpenedEgress,
    ReferenceSnapshot,
} from "@party-stack/ontology-backend/owned";
import type { EgressRequest, EgressReference, EgressBinding } from "@party-stack/ontology-spec";
import type { ReleaseGraph, ReleaseNode } from "@party-stack/ontology-storage/module";

export type { EgressProvider, EgressTarget, EgressGrant } from "@party-stack/ontology-backend/owned";

export function egressCatalog(input: Readonly<Record<string, EgressProvider>> = {}) {
    return new Map(
        Object.entries(input).map(([name, provider]) => {
            const { version, origin, source } = provider;
            const url = new URL(origin);
            if (
                !name.trim() ||
                !version.trim() ||
                url.protocol !== "https:" ||
                url.origin !== origin ||
                (source && (!source.objectType.trim() || !source.property.trim()))
            )
                throw new TypeError("Invalid egress target.");
            const pin: EgressTarget = Object.freeze({
                version,
                origin,
                ...(provider.createWebSocket && { webSocket: true as const }),
                ...(source && {
                    source: Object.freeze({ objectType: source.objectType, property: source.property }),
                }),
            });
            return [
                name,
                {
                    pin,
                    fetch: provider.fetch.bind(provider),
                    createWebSocket: provider.createWebSocket?.bind(provider),
                },
            ] as const;
        })
    );
}
type Registry = ReturnType<typeof egressCatalog>;

export function egressPins(graph: ReleaseGraph, providers: Registry) {
    const pins = new Map<string, EgressTarget>();
    for (const node of Object.values(graph.nodes))
        for (const [slot, edge] of Object.entries(node.egress ?? {})) {
            const pin = providers.get(edge.destination)?.pin;
            if (!pin || !!pin.source !== !!edge.reference || (edge.webSocket && !pin.webSocket))
                throw new TypeError("Missing egress provider or mismatched source for " + slot + ".");
            const source = pin.source;
            if (source) {
                const ir = nodeOntology(graph, node);
                const property = ir.objectTypes
                    .find((t) => t.name === source.objectType)
                    ?.properties.find((p) => p.name === source.property);
                const types = new Map(ir.types.map((t) => [t.name, t.type]));
                if (
                    !property ||
                    !Array.from(handleTypes(property.type, types)).some(
                        (t) => t.kind === "egressReference" && t.value.egress === slot
                    )
                )
                    throw new TypeError("Egress source does not grant " + slot + ".");
            }
            pins.set(edge.destination, pin);
        }
    return pins.size ? Object.freeze(Object.fromEntries(pins)) : undefined;
}

const denied = () => failure("NotFound", "Resource not found.");
const invalid = () => failure("InvalidRequest", "This request exceeds the egress grant.");
const unreachable = () => failure("Unavailable", "Egress request failed.");
const sanitize = (error: BackendError) =>
    error.kind === "Unauthenticated"
        ? failure("Unauthenticated", "Connection authentication required.")
        : unreachable();
const requestHeaders = new Set(["accept", "content-type", "if-match", "if-none-match", "range"]);
const responseHeaders = [
    "content-type",
    "content-length",
    "content-range",
    "etag",
    "last-modified",
    "retry-after",
];
function destination(origin: string, edge: EgressBinding, path: string) {
    // The application supplies an absolute path, never a URL. Admit a small
    // portable path alphabet. Keep escapes and user data in the query string.
    const route = typeof path === "string" && path.split("?", 1)[0];
    const prefix = edge.pathPrefix;
    if (
        !route ||
        !/^\/[A-Za-z0-9._@~:/-]*$/.test(route) ||
        route.includes("//") ||
        route.split("/").some((p) => p === "." || p === "..") ||
        /[\s#\\]/.test(path) ||
        (route !== prefix && !route.startsWith(prefix.endsWith("/") ? prefix : prefix + "/"))
    )
        throw invalid();
    const url = new URL(path, origin);
    if (url.origin !== origin || url.pathname !== route) throw invalid();
    return url;
}

function prepare(
    origin: string,
    edge: EgressBinding,
    signal: AbortSignal,
    path: string,
    init?: EgressRequest
) {
    const method = init?.method ?? "GET";
    if (!edge.methods.includes(method)) throw invalid();
    const url = destination(origin, edge, path);
    const headers = new Headers(init?.headers);
    headers.forEach((_, key) => {
        if (!requestHeaders.has(key)) throw invalid();
    });
    return new Request(url, {
        method,
        headers,
        body: init?.body,
        // Node requires an explicit duplex mode for a streamed request body.
        ...(init?.body instanceof ReadableStream ? { duplex: "half" as const } : {}),
        signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
        credentials: "omit",
        // Manual also works on older Workers compatibility dates. The response
        // guard below rejects redirects without contacting a second origin.
        redirect: "manual",
        cache: "no-store",
    });
}

const response = Effect.fnUntraced(function* (value: Response) {
    if (
        value.redirected ||
        value.type === "opaqueredirect" ||
        value.status < 200 ||
        (value.status >= 300 && value.status < 400 && value.status !== 304)
    ) {
        yield* Effect.promise(async () => {
            await value.body?.cancel().catch(() => {});
        });
        return yield* unreachable();
    }
    const headers = new Headers();
    for (const key of responseHeaders) {
        const header = value.headers.get(key);
        if (header !== null) headers.set(key, header);
    }
    return new Response(value.body, { status: value.status, headers });
});

type Admission = <A, R>(use: Effect.Effect<A, BackendError, R>) => Effect.Effect<A, BackendError, R>;
export type EgressCheck = (
    ref: EgressReference,
    snapshot?: ReferenceSnapshot
) => Effect.Effect<void, BackendError>;

/** An egress belongs to the view that issued it. Scope, generation and row
 * checks run on use, even when the application holds onto the open client. */
export function bindEgress(
    node: ReleaseNode,
    request: InstanceRequest,
    registry: Registry,
    admit: Admission,
    verify: EgressCheck,
    forward: (ref: EgressReference) => ReturnType<OpenEgress>
) {
    const { deployment, partition, principal } = request;
    const open = Effect.fnUntraced(function* (
        edge: EgressBinding,
        ref?: EgressReference,
        snapshot?: ReferenceSnapshot
    ) {
        const provider = registry.get(edge.destination);
        const pins = deployment.egress;
        const expected = pins && Object.hasOwn(pins, edge.destination) && pins[edge.destination];
        if (!provider || !expected || identity(expected) !== identity(provider.pin))
            return yield* failure(
                "InvalidConfiguration",
                "The egress target changed. Deploy the reviewed target first."
            );
        const { source, origin } = provider.pin;
        if (
            source
                ? source.objectType !== ref?.source?.objectType || source.property !== ref?.source?.property
                : !!ref
        )
            return yield* denied();
        const grant = Object.freeze({
            deployment: deployment.name,
            node: request.node,
            ...(request.reference && { reference: request.reference }),
            partition,
            principal,
            ...(ref?.source && { source: ref.source }),
        });
        const check = ref ? verify(ref, snapshot) : Effect.void;
        yield* admit(check);
        const scope = yield* Effect.scope;
        const lifetime = new AbortController();
        yield* Effect.addFinalizer(() => Effect.sync(() => lifetime.abort()));
        const fetch: OpenedEgress["fetch"] = (path, options) =>
            admit(
                Effect.gen(function* () {
                    if (lifetime.signal.aborted)
                        return yield* failure("SessionExpired", "The egress handle expired.");
                    const abort = new AbortController();
                    const outgoing = yield* Effect.try({
                        try: () =>
                            prepare(
                                origin,
                                edge,
                                AbortSignal.any([abort.signal, lifetime.signal]),
                                path,
                                options
                            ),
                        catch: invalid,
                    });
                    yield* check;
                    if (outgoing.signal.aborted) return yield* unreachable();
                    // A provider can require a scoped connection while its response
                    // streams. Keep it until the caller releases this egress.
                    return yield* Effect.suspend(() => provider.fetch(outgoing, grant)).pipe(
                        Scope.provide(scope),
                        Effect.flatMap(response),
                        Effect.mapError(sanitize),
                        Effect.catchDefect(() => Effect.fail(unreachable())),
                        Effect.onInterrupt(() => Effect.sync(() => abort.abort()))
                    );
                })
            );
        const webSocket: OpenedEgress["webSocket"] = (path) =>
            Effect.gen(function* () {
                const connect = provider.createWebSocket;
                if (!edge.webSocket || !connect) return yield* invalid();
                const url = yield* Effect.try({
                    try: () => {
                        const url = destination(origin, edge, path);
                        url.protocol = "wss:";
                        return url.href;
                    },
                    catch: invalid,
                });
                const active = Effect.suspend(() =>
                    lifetime.signal.aborted
                        ? Effect.fail(failure("SessionExpired", "The egress handle expired."))
                        : check
                );
                const remote = yield* admit(
                    active.pipe(
                        Effect.andThen(() =>
                            // Register ownership inside the admission lock. An interruption
                            // before the channel installs its listeners must still close it.
                            Effect.acquireRelease(
                                Effect.suspend(() => connect(url, grant)).pipe(
                                    Effect.mapError(sanitize),
                                    Effect.catchDefect(() => Effect.fail(unreachable()))
                                ),
                                ({ socket }) => Effect.sync(() => closeNativeSocket(socket)),
                                { interruptible: true }
                            )
                        )
                    )
                );
                const channel = yield* socketChannel(remote.socket, lifetime.signal);
                const allowed = remote.check
                    ? active.pipe(
                          Effect.andThen(
                              remote.check.pipe(
                                  Effect.mapError(sanitize),
                                  Effect.catchDefect(() => Effect.fail(unreachable()))
                              )
                          )
                      )
                    : active;
                yield* admit(allowed).pipe(Effect.onError(() => Effect.ignore(channel.close())));
                return guardSocket(channel, (work) => admit(allowed.pipe(Effect.andThen(work))));
            });
        return Object.freeze({ fetch, webSocket });
    });
    const fixed: Record<string, ReturnType<OpenEgress>> = Object.create(null);
    const bindings = node.egress ?? {};
    for (const [slot, edge] of Object.entries(bindings)) if (!edge.reference) fixed[slot] = open(edge);
    const sourced: OpenEgress = (value, snapshot) =>
        Schema.decodeUnknownEffect(SourcedEgressReference)(value).pipe(
            Effect.mapError(denied),
            Effect.flatMap(({ egress, source }) => {
                const edge = Object.hasOwn(bindings, egress) && bindings[egress];
                const ref = Object.freeze({ egress, source: Object.freeze(source) });
                if (edge) return edge.reference ? open(edge, ref, snapshot) : Effect.fail(denied());
                // A composition or cache may narrow its upstream's policy. Each layer
                // must still grant the property at dispatch, including the authority.
                const check = verify(ref, snapshot);
                return admit(
                    check.pipe(
                        Effect.andThen(() => forward(ref)),
                        Effect.map((upstream): OpenedEgress =>
                            Object.freeze({
                                fetch: (path: string, init?: EgressRequest) =>
                                    admit(check.pipe(Effect.andThen(() => upstream.fetch(path, init)))),
                                webSocket: (path: string) =>
                                    admit(check).pipe(
                                        Effect.andThen(() => upstream.webSocket(path)),
                                        Effect.map((socket) =>
                                            guardSocket(socket, (work) =>
                                                admit(check.pipe(Effect.andThen(work)))
                                            )
                                        )
                                    ),
                            })
                        )
                    )
                );
            })
        );
    return { fixed: Object.freeze(fixed), sourced };
}
