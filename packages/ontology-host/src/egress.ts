import { egressRequest, egressResponse, egressUrl } from "@party-stack/ontology-backend/egress";
import { egress } from "@party-stack/ontology-spec";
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
    EgressTarget as Target,
    OwnedBackendService,
    OpenEgress,
    OpenedEgress,
    ReferenceSnapshot,
} from "@party-stack/ontology-backend/owned";
import type {
    ReleaseManifest,
    EgressRequest,
    EgressReference,
    EgressBinding,
} from "@party-stack/ontology-spec";
import type { UserId } from "@party-stack/ontology-spec/utils";
import type { ReleaseGraph, ReleaseNode } from "@party-stack/ontology-storage/module";

export type { EgressProvider, EgressGrant } from "@party-stack/ontology-backend/owned";

export type EgressTarget = Target & { readonly owned?: true };
type Transport = Pick<EgressProvider, "fetch" | "createWebSocket">;
/** Trusted code in an owned activation. The source property must be
 * readable on each request. No backend travels in a grant or a release. */
export interface OwnedEgressProvider extends Target {
    readonly source: NonNullable<Target["source"]>;
    readonly bind: (owner: OwnedBackendService) => Effect.Effect<Transport, BackendError, Scope.Scope>;
}
export type LocalEgress = ReadonlyMap<string, Transport>;
const transport = (provider: Transport): Transport => ({
    fetch: provider.fetch.bind(provider),
    createWebSocket: provider.createWebSocket?.bind(provider),
});

export function egressCatalog(input: Readonly<Record<string, EgressProvider | OwnedEgressProvider>> = {}) {
    return new Map(
        Object.entries(input).map(([name, provider]) => {
            const { version, origin, source } = provider;
            const url = new URL(origin);
            if (
                !name.trim() ||
                !version.trim() ||
                url.protocol !== "https:" ||
                url.origin !== origin ||
                ("bind" in provider && !source) ||
                (source && (!source.objectType.trim() || !source.property.trim()))
            )
                throw new TypeError("Invalid egress target.");
            const webSocket = !!("bind" in provider ? provider.webSocket : provider.createWebSocket);
            const bounds = provider.limits && egress(name, { ...provider.limits, webSocket });
            const pin: EgressTarget = Object.freeze({
                ...(bounds && {
                    limits: Object.freeze({ methods: bounds.methods, pathPrefix: bounds.pathPrefix }),
                }),
                version,
                origin,
                ...("bind" in provider && { owned: true as const }),
                ...(webSocket && {
                    webSocket: true as const,
                }),
                ...(source && {
                    source: Object.freeze({ objectType: source.objectType, property: source.property }),
                }),
            });
            return [
                name,
                {
                    pin,
                    driver: "bind" in provider ? undefined : transport(provider),
                    bind: "bind" in provider ? provider.bind.bind(provider) : undefined,
                },
            ] as const;
        })
    );
}
type Registry = ReturnType<typeof egressCatalog>;

/** Allocate a credential driver once per authority, within the same scope
 * as its changes, encryption keys and storage. */
export const localEgress = Effect.fnUntraced(function* (
    node: ReleaseNode,
    registry: Registry,
    owner: OwnedBackendService
) {
    let drivers: Map<string, Transport> | undefined;
    for (const { destination } of Object.values(node.egress ?? {})) {
        const provider = registry.get(destination);
        if (!provider?.bind || drivers?.has(destination)) continue;
        const driver = yield* provider.bind(owner);
        if (!!driver.createWebSocket !== !!provider.pin.webSocket)
            return yield* failure("InvalidConfiguration", "Mismatched local egress transport.");
        drivers ??= new Map();
        drivers.set(destination, transport(driver));
    }
    return drivers;
});

export function egressPins(graph: ReleaseGraph, providers: Registry) {
    const pins = new Map<string, EgressTarget>();
    for (const node of Object.values(graph.nodes))
        for (const [slot, edge] of Object.entries(node.egress ?? {})) {
            const pin = providers.get(edge.destination)?.pin;
            if (
                !pin ||
                (pin.owned && node.implementation.kind !== "owned") ||
                !!pin.source !== !!edge.reference ||
                (edge.webSocket && !pin.webSocket)
            )
                throw new TypeError("Missing egress provider or mismatched source for " + slot + ".");
            if (pin.limits) {
                // Check the complete prefix with the same segment rules as the request path.
                const { methods } = pin.limits;
                egressUrl(pin.origin, pin.limits, edge.pathPrefix);
                if (!edge.methods.every((method) => methods.includes(method)))
                    throw new TypeError("Egress methods exceed the provider's grant for " + slot + ".");
            }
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
const response = Effect.fnUntraced(function* (value: Response) {
    const result = egressResponse(value);
    if (result) return result;
    yield* Effect.promise(async () => {
        await value.body?.cancel().catch(() => {});
    });
    return yield* unreachable();
});

type Admission = <A, R>(use: Effect.Effect<A, BackendError, R>) => Effect.Effect<A, BackendError, R>;
export type EgressCheck = (
    ref: EgressReference,
    snapshot?: ReferenceSnapshot
) => Effect.Effect<void, BackendError>;

type EgressRequestContext = Pick<
    InstanceRequest,
    "deployment" | "partition" | "node" | "reference" | "principal"
>;

/** A wake has an address and a user, never the opening caller's session,
 * fixed ontology clients or a grant to walk the caller's parent path. */
export function backgroundEgress(
    node: ReleaseNode,
    address: Omit<EgressRequestContext, "principal">,
    registry: Registry,
    drivers: LocalEgress | undefined,
    admit: Admission
) {
    if (!node.egress) return;
    return (user: UserId, verify: EgressCheck) =>
        bindEgress(
            node,
            { ...address, principal: Object.freeze({ user }) },
            registry,
            () => drivers,
            admit,
            verify,
            () => Effect.fail(denied())
        );
}

/** Pin the destinations an unfinished call could reach. Unrelated ambient
 * imports must not invalidate a pending call. Any readable account is
 * potentially selectable, but actual access remains a live policy check. */
export function functionDestinations(
    node: ReleaseNode,
    manifest: ReleaseManifest,
    deployment: InstanceRequest["deployment"]
) {
    if (!node.egress) return;
    const edges = Object.entries(node.egress).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const result: Record<string, string> = Object.create(null);
    for (const [name, fn] of Object.entries(manifest.implementation?.functions ?? {})) {
        const targets = edges.flatMap(([slot, edge]) =>
            edge.reference || fn.egress?.includes(slot)
                ? [[slot, edge, deployment.egress?.[edge.destination]]]
                : []
        );
        if (targets.length) result[name] = identity(targets);
    }
    return result;
}

/** An egress belongs to the view that issued it. Scope, generation and row
 * checks run on use, even when the application holds onto the open client. */
export function bindEgress(
    node: ReleaseNode,
    request: EgressRequestContext,
    registry: Registry,
    local: () => LocalEgress | undefined,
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
        const entry = registry.get(edge.destination);
        const provider = entry?.driver ?? local()?.get(edge.destination);
        const pins = deployment.egress;
        const expected = pins && Object.hasOwn(pins, edge.destination) && pins[edge.destination];
        if (!entry || !provider || !expected || identity(expected) !== identity(entry.pin))
            return yield* failure(
                "InvalidConfiguration",
                "The egress target changed. Deploy the reviewed target first."
            );
        const { source, origin } = entry.pin;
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
                            egressRequest(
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
                        const url = egressUrl(origin, edge, path);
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
