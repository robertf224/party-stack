import { immutableDefinition } from "@party-stack/ontology-spec";
import { SourcedEgressReference, SourcedOntologyReference } from "@party-stack/ontology-spec/effect";
import { compileQuery, isTypedQuery } from "@party-stack/ontology-spec/query";
import { handlerIdentity, referenceTargets } from "@party-stack/ontology-spec/utils";
import { satisfiesModuleVersion } from "@party-stack/ontology-storage/module";
import { Context, Effect, FiberSet, Semaphore, Schema, Stream, Scope } from "effect";
import { attachmentReader, guardedAttachments, promiseAttachments } from "./attachments.js";
import { BackendError, classifyBackendFailure } from "./errors.js";
import { CurrentExecutionContext, CurrentQueryAuthorization } from "./policy.js";
import { queryData, executeQuery } from "./query.js";
import type { OntologyBackendService } from "./index.js";
import type { OwnedReadTransaction } from "./owned.js";
import type { AttachmentReader, EffectAttachmentReader } from "@party-stack/ontology-spec";
import type {
    OntologyIR,
    TypeDef,
    ParentObject,
    EgressReference,
    WebSocketMessage,
    EgressClient,
    EffectWebSocketChannel,
    EgressRequest,
    HttpEvent,
    HttpForward,
    HttpUpgrade,
    OntologyReference,
    QueryDocument,
    ReleaseManifest,
} from "@party-stack/ontology-spec";
import type { AnyTypedQuery } from "@party-stack/ontology-spec/query";

type Values = Record<string, unknown>;
/** The host lends one transport directly to a packaged egress handler.
 * The body and the returned stream never pass through action parameters,
 * results, durable receipts, or an untrusted caller. */
export type HttpDispatch = {
    readonly event: HttpEvent;
    readonly forward?: (
        options: HttpForward
    ) => Effect.Effect<{ status: number; headers: Record<string, string> }, BackendError>;
    readonly upgrade?: (options: HttpUpgrade) => Effect.Effect<void, BackendError>;
};
export interface OpenedEgress {
    /** Recheck this host's current permission without contacting the remote
     * service. Needed when a warm consumer can skip fetch or socket setup.
     * This says nothing about upstream data freshness or token validity. */
    readonly check: Effect.Effect<void, BackendError>;
    readonly webSocket: (
        path: string
    ) => Effect.Effect<EffectWebSocketChannel<BackendError>, BackendError, Scope.Scope>;
    readonly fetch: (path: string, options?: EgressRequest) => Effect.Effect<Response, BackendError>;
}
export type OpenEgress = (
    ref: EgressReference,
    read?: ReferenceSnapshot
) => Effect.Effect<OpenedEgress, BackendError, Scope.Scope>;
/** The visible schema can be narrower than the bound contract for a particular caller. */
export interface OntologyView {
    /** Trusted calls only. A serving endpoint never forwards this capability. */
    readonly egress?: { readonly open: (ref: EgressReference) => ReturnType<OpenEgress> };
    /** Follow a reference read through this view, retaining the authenticated caller. */
    readonly open: (reference: OntologyReference) => Effect.Effect<OntologyView, BackendError, Scope.Scope>;
    readonly backend: OntologyBackendService;
    readonly ir: OntologyIR;
    readonly context: Values;
}
/** A trusted provider can evaluate the caller's policy for the source row
 * inside its existing transaction. The host still verifies the property. */
export type ReferenceSnapshot = (ir: OntologyIR) => Effect.Effect<Values | undefined, BackendError>;
type ResolveImport = ReturnType<OntologyView["open"]>;
/** Transport adapters carry these capabilities only between trusted hosts.
 * No caller, selector or backend locator can be passed to an import. */
export interface InvocationImport<Resolve = ResolveImport> {
    readonly contractId: string;
    readonly version?: string;
    /** A row-selected target travels with its contract but no ambient grant. */
    readonly fixed?: { readonly reference: OntologyReference; readonly resolve: Resolve };
}
/** The owner of a slot resolves it. A service call identifies its installed
 * action. The host derives the account from the release, never from a guest. */
export type EgressImport = (serviceAction?: string) => ReturnType<OpenEgress>;
export type ValueImport = (serviceAction?: string) => Effect.Effect<unknown, BackendError, Scope.Scope>;
interface HandlerInvocation {
    readonly parentObject?: ParentObject | null;
    readonly user?: string | number;
    readonly receiptScope: string;
    readonly receiptAccess: string;
    readonly context: Values;
    readonly imports: Readonly<Record<string, InvocationImport>>;
    /** Only the fixed imports get an ambient handle. */
    readonly egress?: Readonly<Record<string, EgressImport>>;
    readonly values?: Readonly<Record<string, ValueImport>>;
    /** Only deployed, row-backed slots may issue grants. The host identifies
     * the approved edge independently of action data and fixed imports. */
    readonly egressIssuers?: Readonly<Record<string, string>>;
    readonly openEgress?: OpenEgress;
    /** Trusted transports can lend the provider's current read snapshot while the handler
     * waits. Only the host determines which source and policy queries to run. */
    readonly open?: (ref: OntologyReference, read?: ReferenceSnapshot) => ReturnType<OntologyView["open"]>;
}
export const CurrentInvocation = Context.Reference<HandlerInvocation | undefined>(
    "@party-stack/ontology-host/CurrentInvocation",
    { defaultValue: () => undefined }
);

const failure = (kind: "SessionExpired" | "InvalidConfiguration" | "NotFound", message: string) =>
    new BackendError({ operation: "executeFunction", kind, message, retryable: false });
const expired = () => failure("SessionExpired", "This function has returned.");

/** Read only the fixed dependencies declared by this entry point. Stored
 * handles still have to pass the caller's current source policy when used. */
export function withHandlerImports(inputs: Readonly<Record<string, TypeDef>> = {}) {
    return <A>(run: Effect.Effect<A, BackendError>) =>
        Effect.flatMap(CurrentInvocation, (source) => {
            if (!source)
                return Object.keys(inputs).length
                    ? Effect.fail(failure("InvalidConfiguration", "Function imports need a host."))
                    : run;
            if (!Object.keys(inputs).length && !source.egress && !source.values) return run;
            const egress: Record<string, EgressImport> = Object.create(null);
            const values: Record<string, ValueImport> = Object.create(null);
            for (const [key, type] of Object.entries(inputs)) {
                if (type.kind === "egressReference" && source.egress && Object.hasOwn(source.egress, key))
                    egress[key] = source.egress[key]!;
                else if (
                    type.kind !== "egressReference" &&
                    source.values &&
                    Object.hasOwn(source.values, key)
                )
                    values[key] = source.values[key]!;
                else
                    return Effect.fail(failure("InvalidConfiguration", "Missing handler input " + key + "."));
            }
            return Effect.provideService(
                run,
                CurrentInvocation,
                Object.freeze({ ...source, egress: Object.freeze(egress), values: Object.freeze(values) })
            );
        });
}

/** Check the release's expected slots before running any user code. Fixed
 * imports are private capabilities. Serializing one discards its authority. */
export const bindInvocation = Effect.fnUntraced(function* (
    invocation: HandlerInvocation | undefined,
    {
        requirements,
        ontology,
        read,
        serviceAction,
        inputs,
    }: {
        readonly inputs?: Readonly<Record<string, TypeDef>>;
        readonly requirements?: ReleaseManifest["imports"];
        readonly ontology?: OntologyIR;
        readonly read?: (ref: OntologyReference | EgressReference) => ReferenceSnapshot | undefined;
        readonly serviceAction?: string;
    }
) {
    const local = new Map<OntologyReference, ResolveImport>();
    const env: Record<string, OntologyReference | EgressReference> = Object.create(null);
    const fixedEgress = new Map<EgressReference, EgressImport>();
    const sourced = ontology && requirements ? referenceTargets(ontology) : undefined;
    for (const [slot, binding] of Object.entries(invocation?.egress ?? {})) {
        const ref = Object.freeze({ egress: slot });
        env[slot] = ref;
        fixedEgress.set(ref, binding);
    }
    for (const [slot, expected] of Object.entries(requirements ?? {})) {
        const binding = invocation && Object.hasOwn(invocation.imports, slot) && invocation.imports[slot];
        if (
            !binding ||
            (binding.fixed === undefined) !== (sourced?.has(slot) ?? false) ||
            binding.contractId !== expected.contract ||
            !satisfiesModuleVersion(binding.version, expected.version)
        )
            return yield* failure("InvalidConfiguration", "No matching module import " + slot + ".");
        if (!binding.fixed) continue;
        env[slot] = binding.fixed.reference;
        local.set(binding.fixed.reference, binding.fixed.resolve);
    }
    // A handler can pass a mutable object. Issue the grant and lend the
    // transaction from the very same decoded locator, even across awaits.
    const missing = () => failure("NotFound", "Resource not found.");
    const open: OntologyView["open"] = (ref) =>
        Effect.flatMap(CurrentInvocation, (active) => {
            if (active !== invocation) return Effect.fail(expired());
            const fixed = local.get(ref);
            if (fixed) return fixed;
            const follow = invocation?.open;
            if (!follow) return Effect.fail(missing());
            return Schema.decodeUnknownEffect(SourcedOntologyReference)(ref).pipe(
                Effect.mapError(missing),
                Effect.map(immutableDefinition),
                Effect.flatMap((value) => follow(value, read?.(value)))
            );
        });
    const openEgress = (ref: EgressReference) =>
        Effect.flatMap(CurrentInvocation, (active) => {
            if (active !== invocation) return Effect.fail(expired());
            const fixed = fixedEgress.get(ref);
            if (fixed) return fixed(serviceAction);
            const follow = invocation?.openEgress;
            if (!follow) return Effect.fail(missing());
            return Schema.decodeUnknownEffect(SourcedEgressReference)(ref).pipe(
                Effect.mapError(missing),
                Effect.map(immutableDefinition),
                Effect.flatMap((value) => follow(value, read?.(value)))
            );
        });
    const values: Values = Object.create(null);
    const names = inputs
        ? Object.keys(inputs).filter((key) => inputs[key]!.kind !== "egressReference")
        : Object.keys(invocation?.values ?? {});
    for (const name of names) {
        if (!invocation?.values || !Object.hasOwn(invocation.values, name) || Object.hasOwn(env, name))
            return yield* failure(
                "InvalidConfiguration",
                "Missing or conflicting handler input " + name + "."
            );
        values[name] = yield* Effect.scoped(invocation.values[name]!(serviceAction));
    }
    return {
        env: Object.freeze({ ...values, ...env }),
        values: Object.freeze(values),
        grants: Object.freeze(env),
        open,
        egress: Object.freeze({ open: openEgress }),
    };
});

type Selection = QueryDocument | AnyTypedQuery | Readonly<Record<string, AnyTypedQuery>>;
type Settings = { readonly inputs?: Values };
type Read = (document: QueryDocument, options?: Settings) => Effect.Effect<Values, BackendError>;
const classify = (cause: unknown) => classifyBackendFailure("executeFunction", cause);
const execution = Context.Reference<object | undefined>("@party-stack/ontology-backend/FunctionScope", {
    defaultValue: () => undefined,
});

/** Packaged code receives the same typed reads through every borrowed view. */
export const runHandlerQuery = Effect.fnUntraced(function* (
    schema: OntologyIR,
    read: Read,
    q: Selection,
    settings?: Settings
) {
    const typed = yield* Effect.try({
        try: () => (isTypedQuery(q) ? compileQuery(q, { ir: schema }) : undefined),
        catch: classify,
    });
    const data = yield* read(typed?.document ?? (q as QueryDocument), settings);
    return typed ? typed.unwrap(data) : data;
});

/** One function invocation owns a port and all borrowed clients. Each query
 * gets one authorized snapshot. Idle generators and network requests hold no database locks. */
export type InvocationRead = <A>(
    body: (tx: OwnedReadTransaction) => Effect.Effect<A, BackendError>
) => Effect.Effect<A, BackendError>;
type ModuleHandler = (parameters: Values, client: unknown) => unknown;
const prepare = (
    manifest: ReleaseManifest,
    reader: Pick<import("./owned.js").FunctionReader, "snapshot" | "attachments">,
    parameters: Values,
    handler: ModuleHandler,
    token: object,
    snapshot?: { readonly parentObject: ParentObject | null }
) =>
    Effect.gen(function* () {
        const owner = yield* Effect.scope;
        const read = reader.snapshot;
        const invocation = yield* CurrentInvocation;
        const context = invocation?.context ?? (yield* CurrentExecutionContext) ?? {};
        const ir = manifest.ontology;
        const accessCheck = (yield* CurrentQueryAuthorization)?.check ?? Effect.void;
        const lock = yield* Semaphore.make(1);
        const { env, open, egress } = yield* bindInvocation(invocation, {
            requirements: manifest.imports,
            inputs: snapshot ? {} : undefined,
            ontology: ir,
            read: (ref) => {
                const source = ref.source;
                return source
                    ? (policy) =>
                          lock.withPermits(1)(
                              read((tx) =>
                                  tx.referenceRow
                                      ? tx.referenceRow(source.objectType, source.primaryKey, policy)
                                      : tx.get(source.objectType, source.primaryKey)
                              )
                          )
                    : undefined;
            },
        });
        const run = yield* FiberSet.makeRuntimePromise<Scope.Scope>();
        let active = true;
        yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
                active = false;
            })
        );
        const borrow = <A, R>(effect: Effect.Effect<A, BackendError, R>) =>
            Effect.flatMap(execution, (current) =>
                active && current === token ? effect : Effect.fail(expired())
            );
        const request = <A, R>(effect: Effect.Effect<A, BackendError, R>) =>
            borrow(Effect.andThen(accessCheck, effect));
        const client = (
            schema: OntologyIR,
            read: Read,
            follow: OntologyView["open"],
            access: OntologyView["egress"],
            files: EffectAttachmentReader<BackendError>
        ): FunctionClient => {
            const attachments = guardedAttachments(files, request);
            const query = (q: Selection, settings?: Settings) =>
                borrow(runHandlerQuery(schema, read, q, settings));
            const child = (ref: OntologyReference) =>
                request(
                    Effect.map(follow(ref), (view) =>
                        client(
                            view.ir,
                            (doc, options) =>
                                Effect.andThen(accessCheck, queryData(view.backend, doc, options)),
                            view.open,
                            view.egress,
                            attachmentReader(view.backend.attachments, owner)
                        )
                    )
                );
            const connect = (ref: EgressReference) =>
                request(
                    Effect.map(
                        access?.open(ref) ?? Effect.fail(failure("NotFound", "Resource not found.")),
                        (remote) =>
                            Object.freeze({
                                check: request(remote.check),
                                fetch: (path: string, options?: EgressRequest) =>
                                    request(remote.fetch(path, options)),
                                webSocket: (path: string) =>
                                    request(
                                        Effect.map(remote.webSocket(path), (socket) =>
                                            Object.freeze({
                                                send: (message: WebSocketMessage) =>
                                                    request(socket.send(message)),
                                                receive: () => request(socket.receive()),
                                                close: () => borrow(socket.close()),
                                            })
                                        )
                                    ),
                            })
                    )
                );
            return Object.freeze({
                attachments: promiseAttachments(attachments, run),
                egress: Object.freeze({
                    open: (ref: EgressReference) =>
                        run(
                            Effect.map(connect(ref), (remote) =>
                                Object.freeze({
                                    check: () => run(remote.check),
                                    fetch: (path: string, options?: EgressRequest) =>
                                        run(remote.fetch(path, options)),
                                    webSocket: (path: string) =>
                                        run(
                                            Effect.map(remote.webSocket(path), (socket) =>
                                                Object.freeze({
                                                    send: (message: WebSocketMessage) =>
                                                        run(socket.send(message)),
                                                    receive: () => run(socket.receive()),
                                                    close: () => run(socket.close()),
                                                })
                                            )
                                        ),
                                })
                            )
                        ),
                }),
                effect: Object.freeze({
                    attachments,
                    query,
                    egress: Object.freeze({ open: connect }),
                    open: (ref: OntologyReference) => Effect.map(child(ref), (next) => next.effect),
                }),
                query: (q: Selection, o?: Settings) => run(query(q, o)),
                open: (ref: OntologyReference) => run(child(ref)),
            });
        };
        const view = client(
            ir,
            (document, options) =>
                lock.withPermits(1)(
                    read((tx) =>
                        executeQuery(document, {
                            reader: { ...tx, ir },
                            context,
                            inputs: options?.inputs,
                        }).pipe(Effect.map((r) => r.value))
                    )
                ),
            open,
            egress,
            reader.attachments ?? attachmentReader(undefined, owner)
        );
        const value = yield* Effect.try({
            try: () =>
                handler(parameters, {
                    ...handlerIdentity(context),
                    env: snapshot ? {} : env,
                    parentObject: invocation?.parentObject ?? snapshot?.parentObject ?? null,
                    // Snapshot actions receive only the local query operation, even
                    // when a JavaScript handler bypasses TypeScript's narrower type.
                    ...(snapshot ? { query: view.query, effect: { query: view.effect.query } } : view),
                }),
            catch: classify,
        });

        return value;
    });
export const executeModuleFunction = (
    manifest: ReleaseManifest,
    reader: Pick<import("./owned.js").FunctionReader, "snapshot" | "attachments">,
    parameters: Values,
    handler: ModuleHandler,
    snapshot?: { readonly parentObject: ParentObject | null }
) => {
    const token = {};
    return Effect.scoped(
        Effect.gen(function* () {
            const value = yield* prepare(manifest, reader, parameters, handler, token, snapshot);
            if (Effect.isEffect(value))
                return yield* Effect.mapError(
                    value as Effect.Effect<unknown, unknown, Scope.Scope>,
                    classify
                );
            return yield* Effect.tryPromise({ try: () => Promise.resolve(value), catch: classify });
        }).pipe(Effect.provideService(execution, token))
    );
};

export const executeModuleStream = (
    manifest: ReleaseManifest,
    reader: Pick<import("./owned.js").FunctionReader, "snapshot" | "attachments">,
    parameters: Values,
    handler: ModuleHandler
) => {
    const token = {};
    return Stream.unwrap(
        Effect.gen(function* () {
            const value = yield* prepare(manifest, reader, parameters, handler, token);
            if (Stream.isStream(value))
                return (value as Stream.Stream<unknown, unknown, Scope.Scope>).pipe(
                    Stream.mapError(classify),
                    Stream.provideService(Scope.Scope, yield* Effect.scope)
                );
            if (
                typeof value === "object" &&
                value !== null &&
                Symbol.asyncIterator in value &&
                typeof value[Symbol.asyncIterator] === "function"
            )
                return Stream.fromAsyncIterable(value as AsyncIterable<unknown>, classify);
            return yield* failure(
                "InvalidConfiguration",
                "A streaming function must return a Stream or AsyncIterable."
            );
        })
    ).pipe(
        Stream.provideService(execution, token),
        Stream.catchDefect((defect) => Stream.fail(classify(defect)))
    );
};

interface FunctionClient {
    readonly attachments: AttachmentReader;
    readonly egress: {
        readonly open: (ref: EgressReference) => Promise<EgressClient>;
    };
    readonly effect: {
        readonly attachments: EffectAttachmentReader<BackendError>;
        readonly egress: NonNullable<OntologyView["egress"]>;
        readonly query: (q: Selection, options?: Settings) => Effect.Effect<unknown, BackendError>;
        readonly open: (
            ref: OntologyReference
        ) => Effect.Effect<FunctionClient["effect"], BackendError, Scope.Scope>;
    };
    readonly query: (q: Selection, options?: Settings) => Promise<unknown>;
    readonly open: (ref: OntologyReference) => Promise<FunctionClient>;
}
