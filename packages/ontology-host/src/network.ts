import { SourcedNetworkReference } from "@party-stack/ontology-spec/effect";
import { handleTypes } from "@party-stack/ontology-spec/utils";
import { nodeOntology } from "@party-stack/ontology-storage/module";
import { Effect, Schema, Scope } from "effect";
import { failure, identity } from "./deployments.js";
import type { AdapterRequest } from "./binding.js";
import type { BackendError } from "@party-stack/ontology-backend";
import type {
    NetworkProvider,
    NetworkTarget,
    OpenNetwork,
    OpenedNetwork,
    ReferenceSnapshot,
} from "@party-stack/ontology-backend/owned";
import type { NetworkRequest, NetworkReference, RestrictedNetwork } from "@party-stack/ontology-spec";
import type { ReleaseGraph, ReleaseNode } from "@party-stack/ontology-storage/module";

export type { NetworkProvider, NetworkTarget, NetworkGrant } from "@party-stack/ontology-backend/owned";

export function networkCatalog(input: Readonly<Record<string, NetworkProvider>> = {}) {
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
                throw new TypeError("Invalid network target.");
            const pin: NetworkTarget = Object.freeze({
                version,
                origin,
                ...(source && {
                    source: Object.freeze({ objectType: source.objectType, property: source.property }),
                }),
            });
            return [name, { pin, fetch: provider.fetch.bind(provider) }] as const;
        })
    );
}
type Registry = ReturnType<typeof networkCatalog>;

export function networkPins(graph: ReleaseGraph, providers: Registry) {
    const pins = new Map<string, NetworkTarget>();
    for (const node of Object.values(graph.nodes))
        for (const [slot, edge] of Object.entries(node.networks ?? {})) {
            const pin = providers.get(edge.network)?.pin;
            if (!pin || !!pin.source !== !!edge.reference)
                throw new TypeError("Missing network provider or mismatched source for " + slot + ".");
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
                        (t) => t.kind === "networkReference" && t.value.network === slot
                    )
                )
                    throw new TypeError("Network source does not grant " + slot + ".");
            }
            pins.set(edge.network, pin);
        }
    return pins.size ? Object.freeze(Object.fromEntries(pins)) : undefined;
}

const denied = () => failure("NotFound", "Resource not found.");
const invalid = () => failure("InvalidRequest", "This request exceeds the network grant.");
const unreachable = () => failure("Unavailable", "Network request failed.");
const requestHeaders = new Set(["accept", "content-type", "if-match", "if-none-match", "range"]);
const responseHeaders = [
    "content-type",
    "content-length",
    "content-range",
    "etag",
    "last-modified",
    "retry-after",
];
function prepare(
    origin: string,
    edge: RestrictedNetwork,
    signal: AbortSignal,
    path: string,
    init?: NetworkRequest
) {
    const method = init?.method ?? "GET";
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
        !edge.methods.includes(method) ||
        (route !== prefix && !route.startsWith(prefix.endsWith("/") ? prefix : prefix + "/"))
    )
        throw invalid();
    const url = new URL(path, origin);
    if (url.origin !== origin || url.pathname !== route) throw invalid();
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
export type NetworkCheck = (
    ref: NetworkReference,
    snapshot?: ReferenceSnapshot
) => Effect.Effect<void, BackendError>;

/** A network belongs to the view that issued it. Scope, generation and row
 * checks run on use, even when the application holds onto the open client. */
export function bindNetworks(
    node: ReleaseNode,
    request: AdapterRequest,
    registry: Registry,
    admit: Admission,
    verify: NetworkCheck,
    forward: (ref: NetworkReference) => ReturnType<OpenNetwork>
) {
    const { deployment, partition, principal } = request;
    const open = Effect.fnUntraced(function* (
        edge: RestrictedNetwork,
        ref?: NetworkReference,
        snapshot?: ReferenceSnapshot
    ) {
        const provider = registry.get(edge.network);
        const pins = deployment.networks;
        const expected = pins && Object.hasOwn(pins, edge.network) && pins[edge.network];
        if (!provider || !expected || identity(expected) !== identity(provider.pin))
            return yield* failure(
                "InvalidConfiguration",
                "The network target changed. Deploy the reviewed target first."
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
        const fetch: OpenedNetwork["fetch"] = (path, options) =>
            admit(
                Effect.gen(function* () {
                    if (lifetime.signal.aborted)
                        return yield* failure("SessionExpired", "The network handle expired.");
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
                    // streams. Keep it until the caller releases this network.
                    return yield* Effect.suspend(() => provider.fetch(outgoing, grant)).pipe(
                        Scope.provide(scope),
                        Effect.flatMap(response),
                        Effect.mapError((error) =>
                            error.kind === "Unauthenticated"
                                ? failure("Unauthenticated", "Connection authentication required.")
                                : unreachable()
                        ),
                        Effect.catchDefect(() => Effect.fail(unreachable())),
                        Effect.onInterrupt(() => Effect.sync(() => abort.abort()))
                    );
                })
            );
        return Object.freeze({ fetch });
    });
    const fixed: Record<string, ReturnType<OpenNetwork>> = Object.create(null);
    const bindings = node.networks ?? {};
    for (const [slot, edge] of Object.entries(bindings)) if (!edge.reference) fixed[slot] = open(edge);
    const sourced: OpenNetwork = (value, snapshot) =>
        Schema.decodeUnknownEffect(SourcedNetworkReference)(value).pipe(
            Effect.mapError(denied),
            Effect.flatMap(({ network, source }) => {
                const edge = Object.hasOwn(bindings, network) && bindings[network];
                const ref = Object.freeze({ network, source: Object.freeze(source) });
                if (edge) return edge.reference ? open(edge, ref, snapshot) : Effect.fail(denied());
                // A composition or cache may narrow its upstream's policy. Each layer
                // must still grant the property at dispatch, including the authority.
                const check = verify(ref, snapshot);
                return admit(
                    check.pipe(
                        Effect.andThen(() => forward(ref)),
                        Effect.map((upstream): OpenedNetwork =>
                            Object.freeze({
                                fetch: (path: string, init?: NetworkRequest) =>
                                    admit(check.pipe(Effect.andThen(() => upstream.fetch(path, init)))),
                            })
                        )
                    )
                );
            })
        );
    return { fixed: Object.freeze(fixed), sourced };
}
