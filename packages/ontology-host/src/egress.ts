import { egressRequest, egressResponse, egressUrl } from "@party-stack/ontology-backend/egress";
import { egress, egressMethods, permitsEgress } from "@party-stack/ontology-spec";
import { SourcedEgressReference } from "@party-stack/ontology-spec/effect";
import { handleTypes } from "@party-stack/ontology-spec/utils";
import { operationOwner, nodeOntology } from "@party-stack/ontology-storage/module";
import { Effect, Schema, Scope } from "effect";
import { failure, identity } from "./deployments.js";
import { closeNativeSocket, guardSocket, socketChannel } from "./egressSocket.js";
import type { InstanceRequest } from "./binding.js";
import type { BackendError } from "@party-stack/ontology-backend";
import type { OpenEgress, OpenedEgress, ReferenceSnapshot } from "@party-stack/ontology-backend/owned";
import type {
    ReleaseManifest,
    EgressRequest,
    EgressReference,
    EgressBinding,
    EgressMethod,
} from "@party-stack/ontology-spec";
import type { ReleaseGraph, ReleaseNode } from "@party-stack/ontology-storage/module";
import type { PlatformEgress } from "@party-stack/runtime";

/** An ordinary policy-authorized action. No transport receives backend access. */
export type SignRequest = (
    name: string,
    parameters: Record<string, unknown>
) => Effect.Effect<unknown, BackendError>;
/** Capture the operator's approval once. The application can name only a
 * concrete HTTPS endpoint. Signing and user checks stay above the transport. */
export function platformEgress(network?: PlatformEgress) {
    if ((network?.fetch || network?.createWebSocket) && !network.version?.trim())
        throw new TypeError("Version a custom egress transport.");
    const grants = (network?.allow ?? []).map((permission) => {
        const origin = typeof permission === "string" ? permission : permission.origin;
        if (typeof origin !== "string" || new URL(origin).origin !== origin)
            throw new TypeError("Expected a canonical HTTPS origin.");
        if (typeof permission === "string") return egress(origin, { methods: egressMethods });
        if (!Array.isArray(permission.methods) || typeof permission.pathPrefix !== "string")
            throw new TypeError("Expected an explicit egress boundary.");
        return egress(origin, {
            methods: permission.methods as readonly EgressMethod[],
            pathPrefix: permission.pathPrefix,
            webSocket: permission.webSocket,
        });
    });
    const createWebSocket = network?.createWebSocket?.bind(network);
    const fetch: NonNullable<PlatformEgress["fetch"]> =
        network?.fetch?.bind(network) ?? ((request) => Effect.tryPromise(() => globalThis.fetch(request)));
    return {
        version: network?.version ?? "https/1",
        permits: (edge: EgressBinding) =>
            (!edge.webSocket || !!createWebSocket) && grants.some((grant) => permitsEgress(grant, edge)),
        fetch,
        createWebSocket,
    };
}
type Transport = ReturnType<typeof platformEgress>;

// Applications never see the handshake. Some services authenticate via
// Sec-WebSocket-Protocol instead of an Authorization request header.
const protocol = Schema.NonEmptyString.check(Schema.isPattern(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/));
const signed = Schema.Struct({
    authorization: Schema.NonEmptyString,
    version: Schema.NonEmptyString,
    protocols: Schema.optional(Schema.NonEmptyArray(protocol)),
});

export function approveEgress(graph: ReleaseGraph, network: Transport) {
    let used = false;
    for (const node of Object.values(graph.nodes))
        for (const [slot, edge] of Object.entries(node.egress ?? {})) {
            if (!network.permits(edge))
                throw new TypeError("Platform has not approved egress for " + slot + ".");
            used = true;
            const signer = typeof edge.authorization === "object" ? edge.authorization : undefined;
            if (signer) {
                const impl = node.implementation;
                if (impl.kind !== "owned") throw new TypeError("Signing requires an owned action.");
                const { manifest } = graph.releases[impl.release]!;
                if (
                    operationOwner(manifest, signer).id !==
                    operationOwner(manifest, { objectType: signer.objectType }).id
                )
                    throw new TypeError("The signing action must belong to the source implementation.");
            }
            if (signer) {
                if (!edge.reference) throw new TypeError("A signer needs a sourced grant.");
                const source = signer;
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
        }
    return used ? network.version : undefined;
}

const denied = () => failure("NotFound", "Resource not found.");
const invalid = () => failure("InvalidRequest", "This request exceeds the egress grant.");
const unreachable = () => failure("Unavailable", "Egress request failed.");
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

/** A wake carries no connection to the opening caller. Its authority is
 * checked by the hosted projection and the signer's own action policy. */
export function backgroundEgress(
    node: ReleaseNode,
    deployment: InstanceRequest["deployment"],
    network: Transport,
    admit: Admission
) {
    if (!node.egress) return;
    return (verify: EgressCheck, sign: SignRequest) =>
        bindEgress(
            node,
            deployment,
            network,
            () => sign,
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
            edge.reference || fn.egress?.includes(slot) ? [[slot, edge, deployment.egress]] : []
        );
        if (targets.length) result[name] = identity(targets);
    }
    return result;
}

/** An egress belongs to the view that issued it. Scope, generation and row
 * checks run on use, even when the application holds onto the open client. */
export function bindEgress(
    node: ReleaseNode,
    deployment: InstanceRequest["deployment"],
    network: Transport,
    signer: () => SignRequest | undefined,
    admit: Admission,
    verify: EgressCheck,
    forward: (ref: EgressReference) => ReturnType<OpenEgress>
) {
    const open = Effect.fnUntraced(function* (
        edge: EgressBinding,
        ref?: EgressReference,
        snapshot?: ReferenceSnapshot
    ) {
        if (deployment.egress !== network.version || !network.permits(edge))
            return yield* failure("InvalidConfiguration", "Egress approval changed. Redeploy before use.");
        const { origin } = edge;
        const auth = typeof edge.authorization === "object" ? edge.authorization : undefined;
        if (auth && (auth.objectType !== ref?.source?.objectType || auth.property !== ref?.source?.property))
            return yield* denied();
        const check = ref ? verify(ref, snapshot) : Effect.void;
        yield* admit(check);
        const scope = yield* Effect.scope;
        const lifetime = new AbortController();
        yield* Effect.addFinalizer(() => Effect.sync(() => lifetime.abort()));
        const credential = Effect.fnUntraced(function* (
            mode: "sign" | "refresh" | "check",
            version?: string
        ) {
            const apply = signer();
            if (!auth || !apply || !ref?.source) return yield* denied();
            const value = yield* apply(auth.actionType, {
                slot: ref.egress,
                key: ref.source.primaryKey,
                mode,
                ...(version !== undefined && { version }),
            }).pipe(
                Effect.flatMap(Schema.decodeUnknownEffect(signed, { onExcessProperty: "error" })),
                Effect.mapError(() => failure("Unauthenticated", "Connection authentication required."))
            );
            // A refresh may have suspended while the caller lost access.
            yield* check;
            if (mode === "check" && value.version !== version) return yield* denied();
            return value;
        });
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
                    const send = Effect.fnUntraced(function* (header?: string) {
                        if (header)
                            yield* Effect.try({
                                try: () => outgoing.headers.set("authorization", header),
                                catch: invalid,
                            });
                        if (outgoing.signal.aborted) return yield* unreachable();
                        return yield* Effect.suspend(() => network.fetch(outgoing)).pipe(
                            Scope.provide(scope),
                            Effect.flatMap(response),
                            Effect.mapError(unreachable),
                            Effect.catchDefect(() => Effect.fail(unreachable())),
                            Effect.onInterrupt(() => Effect.sync(() => abort.abort()))
                        );
                    });
                    if (!auth) return yield* send();
                    const first = yield* credential("sign");
                    const result = yield* send(first.authorization);
                    if (result.status !== 401) return result;
                    yield* Effect.promise(async () => {
                        await result.body?.cancel().catch(() => {});
                    });
                    const fresh = yield* credential("refresh", first.version);
                    // Never replay mutations or an already consumed body.
                    if (outgoing.method !== "GET" && outgoing.method !== "HEAD")
                        return yield* failure("Unauthenticated", "Renewed credentials. Retry the request.");
                    return yield* send(fresh.authorization);
                })
            );
        const webSocket: OpenedEgress["webSocket"] = (path) =>
            Effect.gen(function* () {
                const connect = network.createWebSocket;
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
                const handshake = auth
                    ? yield* admit(active.pipe(Effect.andThen(credential("sign"))))
                    : undefined;
                const remote = yield* admit(
                    active.pipe(
                        Effect.andThen(() =>
                            // Register ownership inside the admission lock. An interruption
                            // before the channel installs its listeners must still close it.
                            Effect.acquireRelease(
                                Effect.suspend(() =>
                                    connect(
                                        url,
                                        handshake?.protocols
                                            ? { protocols: handshake.protocols }
                                            : handshake
                                              ? { authorization: handshake.authorization }
                                              : {}
                                    )
                                ).pipe(
                                    Effect.mapError(unreachable),
                                    Effect.catchDefect(() => Effect.fail(unreachable()))
                                ),
                                (socket) => Effect.sync(() => closeNativeSocket(socket)),
                                { interruptible: true }
                            )
                        )
                    )
                );
                const channel = yield* socketChannel(remote, lifetime.signal);
                const allowed = handshake
                    ? active.pipe(Effect.andThen(credential("check", handshake.version)), Effect.asVoid)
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
