import { queryData } from "@party-stack/ontology-backend";
import { egressRequest, egressResponse, egressUrl } from "@party-stack/ontology-backend/egress";
import { outboundHandler, type FunctionResolvers } from "@party-stack/ontology-backend/owned";
import { egress, httpMethods, permitsEgress, usesActionState } from "@party-stack/ontology-spec";
import { SourcedEgressReference } from "@party-stack/ontology-spec/effect";
import { sub, selectField, field, literal, eq } from "@party-stack/ontology-spec/query/ir";
import { handleTypes } from "@party-stack/ontology-spec/utils";
import { egressPropertyIssuer, nodeOntology } from "@party-stack/ontology-storage/module";
import { Effect, Schema, Scope } from "effect";
import { egressRootKey, failure, identity } from "./deployments.js";
import { closeNativeSocket, guardSocket, socketChannel } from "./socket.js";
import type { InstanceRequest } from "./binding.js";
import type { BackendError } from "@party-stack/ontology-backend";
import type {
    HttpDispatch,
    OpenEgress,
    EgressImport,
    ValueImport,
    OntologyView,
    OpenedEgress,
    ReferenceSnapshot,
} from "@party-stack/ontology-backend/owned";
import type {
    ReleaseManifest,
    EgressRequest,
    HttpForward,
    HttpUpgrade,
    HttpRequest,
    EgressReference,
    EgressBinding,
    HttpMethod,
} from "@party-stack/ontology-spec";
import type { ReleaseGraph, ReleaseNode } from "@party-stack/ontology-storage/module";
import type { PlatformEgress } from "@party-stack/runtime";

/** Only the transport can lend an exchange. There is no callable ontology action. */
export type DispatchHttp = (
    slot: string,
    exchange: HttpDispatch,
    caller?: string | number
) => Effect.Effect<void, BackendError>;
/** Capture the operator's approval once. The application can name only a
 * concrete HTTPS endpoint. Signing and user checks stay above the transport. */
export function platformEgress(network?: PlatformEgress) {
    if ((network?.fetch || network?.createWebSocket) && !network.version?.trim())
        throw new TypeError("Version a custom egress transport.");
    const grants = (network?.allow ?? []).map((permission) => {
        const origin = typeof permission === "string" ? permission : permission.origin;
        if (typeof origin !== "string" || new URL(origin).origin !== origin)
            throw new TypeError("Expected a canonical HTTPS origin.");
        if (typeof permission === "string")
            return { grant: egress(origin, { methods: httpMethods }), delegation: false };
        if ("ingress" in permission) throw new TypeError("An ingress grant cannot approve egress.");
        if (!Array.isArray(permission.methods) || typeof permission.pathPrefix !== "string")
            throw new TypeError("Expected an explicit egress boundary.");
        return {
            delegation: permission.delegation === true,
            grant: egress(origin, {
                methods: permission.methods as readonly HttpMethod[],
                pathPrefix: permission.pathPrefix,
                webSocket: permission.webSocket,
            }),
        };
    });
    const createWebSocket = network?.createWebSocket?.bind(network);
    const fetch: NonNullable<PlatformEgress["fetch"]> =
        network?.fetch?.bind(network) ?? ((request) => Effect.tryPromise(() => globalThis.fetch(request)));
    return {
        version: network?.version ?? "https/1",
        permits: (edge: EgressBinding & { readonly reference?: "policy" }) =>
            (!edge.webSocket || !!createWebSocket) &&
            grants.some(
                ({ grant, delegation }) => (!edge.reference || delegation) && permitsEgress(grant, edge)
            ),
        fetch,
        createWebSocket,
    };
}
type Transport = ReturnType<typeof platformEgress>;

export function approveEgress(graph: ReleaseGraph, network: Transport) {
    let used = false;
    for (const node of Object.values(graph.nodes))
        for (const [slot, edge] of Object.entries(node.egress ?? {})) {
            if (!network.permits(edge))
                throw new TypeError("Platform has not approved egress for " + slot + ".");
            used = true;
            if (edge.handler?.source) {
                const { source } = edge.handler;
                const impl = node.implementation;
                if (impl.kind !== "owned" || !edge.reference)
                    throw new TypeError("HTTP handlers require a local owner.");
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

/** Resolve a reviewed artifact independently from action/function exports.
 * Multiple destinations using the same handler share one loaded artifact. */
export const resolveHandlers = Effect.fn("Host.egressHandlers")(function* (
    graph: ReleaseGraph,
    node: ReleaseNode,
    load: FunctionResolvers["loadJavaScript"]
) {
    const entries = new Map<
        string,
        { runAs?: string | number; invoke: ReturnType<typeof outboundHandler> }
    >();
    const loaded = new Map<string, Readonly<Record<string, unknown>>>();
    for (const [slot, { handler }] of Object.entries(node.egress ?? {})) {
        if (!handler) continue;
        const { artifact, runAs } = handler;
        const release = node.implementation.kind === "owned" && graph.releases[node.implementation.release];
        const source = release && (release.artifacts[artifact] ?? graph.artifacts?.[artifact]);
        if (!load || !release || !source)
            return yield* failure("InvalidConfiguration", "Missing egress implementation.");
        let exports = loaded.get(artifact);
        if (!exports) {
            exports = yield* load({ kind: "egress", id: artifact, source });
            loaded.set(artifact, exports);
        }
        const handlerFn = Object.hasOwn(exports, handler.export) && exports[handler.export];
        if (typeof handlerFn !== "function")
            return yield* failure("InvalidConfiguration", "Missing egress export.");
        const invoke = outboundHandler(
            release.manifest,
            handler,
            handlerFn as Parameters<typeof outboundHandler>[2]
        );
        entries.set(slot, { runAs, invoke });
    }
    return entries;
});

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

/** Only the selector is part of the release. Resolve the current grant
 * under the caller on the same public surface used by an ordinary query.
 * In particular, a selected provider never becomes a general ontology import. */
export const propertyValue = Effect.fn("Host.propertyValue")(function* (
    view: OntologyView,
    source: NonNullable<ReleaseNode["imports"][string]["source"]>
) {
    const object = view.ir.objectTypes.find((o) => o.name === source.objectType);
    if (!object || !object.properties.some((p) => p.name === source.path[0])) return yield* denied();
    const selected = yield* queryData(view.backend, {
        select: [
            sub("rows", {
                from: { source: { objectType: object.name }, binding: "owner" },
                where: eq(field("owner", object.primaryKey), literal(source.primaryKey)),
                select: [selectField("value", field("owner", ...source.path))],
            }),
        ],
    });
    const rows = selected.rows;
    if (!Array.isArray(rows) || rows.length !== 1) return yield* denied();
    const value: unknown = rows[0]?.value;
    if (value === undefined || value === null) return yield* denied();
    return value;
});

export const propertyEgress = Effect.fn("Host.propertyEgress")(function* (
    view: OntologyView,
    source: NonNullable<ReleaseNode["imports"][string]["source"]>
) {
    if (!view.egress) return yield* denied();
    const grant = yield* Schema.decodeUnknownEffect(SourcedEgressReference)(
        yield* propertyValue(view, source)
    ).pipe(Effect.mapError(denied));
    if (
        grant.source.objectType !== source.objectType ||
        grant.source.primaryKey !== source.primaryKey ||
        grant.source.property !== source.path[0]
    )
        return yield* denied();
    return yield* view.egress.open(grant);
});

type Selections<T = ReturnType<OpenEgress>> = Readonly<Record<string, (user: string | number) => T>>;
/** A wake carries no connection to the opening caller. Its authority is
 * checked by the hosted projection and the issuer's policy. */
export function backgroundEgress(
    nodeId: string,
    node: ReleaseNode,
    deployment: InstanceRequest["deployment"],
    network: Transport,
    admit: Admission,
    selections: Selections,
    valueSelections: Selections<ReturnType<ValueImport>>,
    manifest: ReleaseManifest
) {
    if (!node.egress && !Object.keys(selections).length && !Object.keys(valueSelections).length) return;
    return (verify: EgressCheck, dispatch: DispatchHttp, user: string | number) => {
        return bindEgress(
            nodeId,
            node,
            deployment,
            network,
            () => dispatch,
            () => user,
            admit,
            verify,
            () => Effect.fail(denied()),
            {
                manifest,
                selections,
                valueSelections,
                values: Object.fromEntries(
                    Object.entries(valueSelections).map(([slot, resolve]) => [slot, resolve(user)])
                ),
                grants: Object.fromEntries(
                    Object.entries(selections).map(([slot, resolve]) => [slot, resolve(user)])
                ),
            }
        );
    };
}

/** Pin the destinations an unfinished call could reach. Unrelated ambient
 * imports must not invalidate a pending call. Any readable account is
 * potentially selectable, but actual access remains a live policy check. */
export function functionDestinations(
    graph: ReleaseGraph,
    nodeId: string,
    manifest: ReleaseManifest,
    deployment: InstanceRequest["deployment"]
) {
    const node = graph.nodes[nodeId]!;
    const destinations = Object.entries(node.egress ?? {}).map(([slot, edge]) => ({
        slot,
        edge,
        key: egressRootKey(nodeId, node, slot),
    }));
    const properties = Object.entries(node.imports).flatMap(([slot, edge]) => {
        if (!edge.source) return [];
        const issuer = egressPropertyIssuer(graph, nodeId, slot);
        const key = issuer && egressRootKey(issuer.id, issuer.node, issuer.slot);
        return [{ slot, edge, key }];
    });
    const bindings = [...destinations, ...properties];
    if (!bindings.length) return;
    const result: Record<string, string> = Object.create(null);
    for (const [name, fn] of Object.entries(manifest.implementation?.functions ?? {})) {
        const targets = bindings
            .filter(({ slot, edge }) => edge.reference || Object.hasOwn(fn.imports ?? {}, slot))
            .sort(({ slot: a }, { slot: b }) => (a < b ? -1 : a > b ? 1 : 0))
            .map(({ slot, edge, key }) => [
                slot,
                edge,
                deployment.egress,
                key,
                key && deployment.egressRoots?.[key],
            ]);
        if (targets.length) result[name] = identity(targets);
    }
    return result;
}

/** An egress belongs to the view that issued it. Scope, generation and row
 * checks run on use, even when the application holds onto the open client. */
export function bindEgress(
    nodeId: string,
    node: ReleaseNode,
    deployment: InstanceRequest["deployment"],
    network: Transport,
    dispatch: () => DispatchHttp | undefined,
    caller: () => string | number | undefined,
    admit: Admission,
    verify: EgressCheck,
    forward: (ref: EgressReference) => ReturnType<OpenEgress>,
    inputs: {
        readonly manifest?: ReleaseManifest;
        readonly selections: Selections;
        readonly valueSelections?: Selections<ReturnType<ValueImport>>;
        readonly values?: Readonly<Record<string, ReturnType<ValueImport>>>;
        readonly grants: Readonly<Record<string, ReturnType<OpenEgress>>>;
    }
) {
    // Issuance and use must agree on the same installed root. A handler or
    // destination change requires fresh approval even if the slot is reused.
    const issuers: Record<string, string> = Object.create(null);
    for (const [slot, edge] of Object.entries(node.egress ?? {})) {
        if (!edge.reference || deployment.egress !== network.version || !network.permits(edge)) continue;
        const issuer = deployment.egressRoots?.[egressRootKey(nodeId, node, slot)];
        if (issuer) issuers[slot] = issuer;
    }
    const current = (ref: EgressReference) => {
        const issuer = issuers[ref.egress];
        if (!issuer || !ref.grant?.startsWith(issuer + ":")) return false;
        const source = node.egress?.[ref.egress]?.handler?.source;
        return (
            !source ||
            (source.objectType === ref.source?.objectType && source.property === ref.source.property)
        );
    };
    // A cached adapter can answer a read without sending a request. Admission
    // must still check the installed root as well as the account's live policy.
    const checkInput = (ref: EgressReference) => (current(ref) ? verify(ref) : Effect.fail(denied()));
    const open = Effect.fnUntraced(function* (
        slot: string,
        edge: EgressBinding,
        {
            ref,
            snapshot,
            issued = Effect.void,
            actor = caller(),
        }: {
            readonly ref?: EgressReference;
            readonly snapshot?: ReferenceSnapshot;
            readonly issued?: Effect.Effect<void, BackendError>;
            readonly actor?: string | number;
        }
    ) {
        if (deployment.egress !== network.version || !network.permits(edge))
            return yield* failure("InvalidConfiguration", "Egress approval changed. Redeploy before use.");
        const { origin, handler } = edge;
        if (ref ? !current(ref) : handler?.source) return yield* denied();
        const invoke = (exchange: HttpDispatch) => {
            const apply = dispatch();
            return handler && apply ? apply(slot, exchange, actor) : Effect.fail(denied());
        };
        const check = ref ? issued.pipe(Effect.andThen(verify(ref, snapshot))) : Effect.void;
        yield* admit(check);
        const scope = yield* Effect.scope;
        const lifetime = new AbortController();
        yield* Effect.addFinalizer(() => Effect.sync(() => lifetime.abort()));
        const active = Effect.suspend(() =>
            lifetime.signal.aborted
                ? Effect.fail(failure("SessionExpired", "The egress handle expired."))
                : check
        );
        const describe = (path: string, method: HttpMethod, headers: Headers): HttpRequest => ({
            slot,
            source: ref?.source,
            grant: ref?.grant,
            path,
            method,
            headers: Object.fromEntries(headers),
        });
        const fetch: OpenedEgress["fetch"] = (path, options) =>
            admit(
                Effect.gen(function* () {
                    const abort = new AbortController();
                    const incoming = yield* Effect.try({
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
                    const discard = Effect.fnUntraced(function* (result: Response) {
                        yield* Effect.promise(async () => {
                            await result.body?.cancel().catch(() => {});
                        });
                    });
                    let latest: Response | undefined;
                    let attempts = 0;
                    const forward = Effect.fnUntraced(function* (init: HttpForward) {
                        if (
                            attempts++ &&
                            (attempts > 4 || incoming.body || !["GET", "HEAD"].includes(incoming.method))
                        )
                            return yield* invalid();
                        if (latest) {
                            yield* discard(latest);
                            latest = undefined;
                        }
                        const outgoing = yield* Effect.try({
                            try: () => {
                                if (!handler) return incoming;
                                const headers = new Headers(incoming.headers);
                                for (const [key, value] of Object.entries(init.headers ?? {}))
                                    headers.set(key, value);
                                return egressRequest(
                                    origin,
                                    { ...edge, handler: undefined },
                                    incoming.signal,
                                    init.path ?? path,
                                    { method: options?.method, body: incoming.body, headers }
                                );
                            },
                            catch: invalid,
                        });
                        // Handler code can await arbitrary work. Validate again at the actual handoff.
                        yield* active;
                        if (outgoing.signal.aborted) return yield* unreachable();
                        latest = yield* Effect.suspend(() => network.fetch(outgoing)).pipe(
                            Scope.provide(scope),
                            Effect.flatMap(response),
                            Effect.mapError(unreachable),
                            Effect.catchDefect(() => Effect.fail(unreachable())),
                            Effect.onInterrupt(() => Effect.sync(() => abort.abort()))
                        );
                        return { status: latest.status, headers: Object.fromEntries(latest.headers) };
                    });
                    const run = handler
                        ? invoke({
                              event: {
                                  ...describe(path, options?.method ?? "GET", incoming.headers),
                                  kind: "fetch",
                              },
                              forward,
                          })
                        : Effect.asVoid(forward({}));
                    const result = () => latest;
                    yield* run.pipe(
                        Effect.andThen(active),
                        Effect.onError(() => Effect.suspend(() => (latest ? discard(latest) : Effect.void)))
                    );
                    return result() ?? (yield* denied());
                })
            );
        const webSocket: OpenedEgress["webSocket"] = (path) =>
            Effect.gen(function* () {
                const connect = network.createWebSocket;
                if (!edge.webSocket || !connect) return yield* invalid();
                const address = (value: string) =>
                    Effect.try({
                        try: () => {
                            const url = egressUrl(origin, edge, value);
                            url.protocol = "wss:";
                            return url.href;
                        },
                        catch: invalid,
                    });
                yield* address(path);
                const request = describe(path, "GET", new Headers());
                let upgrade: HttpUpgrade | undefined;
                const handshake = () => upgrade;
                if (handler) {
                    yield* admit(
                        active.pipe(
                            Effect.andThen(
                                invoke({
                                    event: { ...request, kind: "webSocket" },
                                    upgrade: (input) =>
                                        Effect.suspend(() => {
                                            if (upgrade) return Effect.fail(invalid());
                                            upgrade = input;
                                            return Effect.void;
                                        }),
                                })
                            )
                        )
                    );
                    if (!handshake()) return yield* denied();
                }
                const selected = handshake() ?? {};
                const url = yield* address(selected.path ?? path);
                const headers = yield* Effect.try({
                    try: () => new Headers(selected.headers),
                    catch: invalid,
                });
                for (const key of headers.keys())
                    if (!edge.requestHeaders?.includes(key)) return yield* invalid();
                const { state, protocols } = selected;
                const remote = yield* admit(
                    active.pipe(
                        Effect.andThen(() =>
                            Effect.acquireRelease(
                                Effect.suspend(() =>
                                    connect(url, {
                                        ...(protocols && { protocols }),
                                        ...(!headers.keys().next().done && {
                                            headers: Object.fromEntries(headers),
                                        }),
                                    })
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
                const allowed =
                    state === undefined
                        ? active
                        : active.pipe(
                              Effect.andThen(() =>
                                  invoke({
                                      event: { ...request, kind: "check", state },
                                      // The handler has to affirm the handshake's continued validity.
                                      // Don't expose any reason from its private authority to the client.
                                  }).pipe(
                                      Effect.mapError(() =>
                                          failure("Unauthenticated", "The socket is no longer authorized.")
                                      )
                                  )
                              ),
                              Effect.andThen(active)
                          );
                yield* admit(allowed).pipe(Effect.onError(() => Effect.ignore(channel.close())));
                return guardSocket(channel, (work) => admit(allowed.pipe(Effect.andThen(work))));
            });
        return Object.freeze({ check: admit(active), fetch, webSocket });
    });
    // A service action may run for a different user, even when its caller
    // could open the selected account. Resolve as the authenticated installer
    // from the verified manifest. A caller-supplied instance handle cannot
    // be reopened this way and must never cross the identity boundary.
    const fixed: Record<string, EgressImport> = Object.create(null);
    const bind =
        <T>(
            slot: string,
            resolve: (service?: string | number) => Effect.Effect<T, BackendError, Scope.Scope>
        ) =>
        (name?: string) => {
            if (name === undefined) return resolve();
            const actions = inputs.manifest?.implementation?.actionTypes;
            const binding = actions && Object.hasOwn(actions, name) ? actions[name] : undefined;
            if (
                !usesActionState(binding) ||
                binding.runAs === undefined ||
                binding.runAs !== deployment.installedBy ||
                !Object.hasOwn(binding.imports ?? {}, slot)
            )
                return Effect.fail(denied());
            return resolve(binding.runAs);
        };
    const values: Record<string, ValueImport> = Object.create(null);
    // Constants are checked, public deployment data, available to the
    // declaring handler regardless of which principal invokes it.
    for (const [slot, value] of Object.entries(node.constants?.values ?? {}))
        values[slot] = bind(slot, () => Effect.succeed(value));
    for (const [slot, value] of Object.entries(inputs.values ?? {})) {
        const selected = inputs.valueSelections?.[slot];
        values[slot] = bind(slot, (service) =>
            service === undefined ? value : (selected?.(service) ?? Effect.fail(denied()))
        );
    }
    const bindings = node.egress ?? {};
    for (const [slot, edge] of Object.entries(bindings)) {
        if (!edge.reference) fixed[slot] = bind(slot, (service) => open(slot, edge, { actor: service }));
    }
    for (const [slot, grant] of Object.entries(inputs.grants)) {
        const selection = Object.hasOwn(inputs.selections, slot) ? inputs.selections[slot] : undefined;
        fixed[slot] = bind(slot, (service) =>
            service === undefined ? grant : (selection?.(service) ?? Effect.fail(denied()))
        );
    }
    const sourced = (
        value: EgressReference,
        snapshot?: ReferenceSnapshot,
        issued: Effect.Effect<void, BackendError> = Effect.void,
        actor = caller()
    ): ReturnType<OpenEgress> =>
        Schema.decodeUnknownEffect(SourcedEgressReference)(value).pipe(
            Effect.mapError(denied),
            Effect.flatMap(({ egress, grant, source }) => {
                const edge = Object.hasOwn(bindings, egress) && bindings[egress];
                const ref = Object.freeze({ egress, grant, source: Object.freeze(source) });
                if (edge)
                    return edge.reference
                        ? open(egress, edge, { ref, snapshot, issued })
                        : Effect.fail(denied());
                // A composition or cache may narrow its upstream's policy. Each layer
                // must still grant the property at dispatch, including the authority.
                const check = issued.pipe(Effect.andThen(verify(ref, snapshot)));
                return admit(
                    check.pipe(
                        Effect.andThen(() => forward(ref)),
                        Effect.map((upstream): OpenedEgress =>
                            Object.freeze({
                                check: admit(check.pipe(Effect.andThen(upstream.check))),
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
    return {
        fixed: Object.freeze(fixed),
        values: Object.freeze(values),
        sourced,
        checkInput,
        issuers: Object.freeze(issuers),
    };
}
