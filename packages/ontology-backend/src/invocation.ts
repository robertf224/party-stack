import { immutableDefinition } from "@party-stack/ontology-spec";
import { SourcedEgressReference, SourcedOntologyReference } from "@party-stack/ontology-spec/effect";
import { compileQuery, isTypedQuery } from "@party-stack/ontology-spec/query";
import { egressTargets, referenceTargets } from "@party-stack/ontology-spec/utils";
import { satisfiesModuleVersion } from "@party-stack/ontology-storage/module";
import { Context, Effect, FiberSet, Semaphore, Schema, type Scope } from "effect";
import { BackendError, classifyBackendFailure } from "./errors.js";
import { CurrentExecutionContext } from "./policy.js";
import { executeQuery } from "./query.js";
import type { OntologyBackendService } from "./index.js";
import type { OwnedReadTransaction } from "./owned.js";
import type {
    OntologyIR,
    ParentObject,
    EgressReference,
    EgressUse,
    EgressProperty,
    EgressMessage,
    EgressClient,
    EffectEgressSocket,
    EgressRequest,
    OntologyReference,
    QueryDocument,
    ReleaseManifest,
} from "@party-stack/ontology-spec";
import type { AnyTypedQuery } from "@party-stack/ontology-spec/query";
import type { RuntimePartition } from "@party-stack/runtime";

type Values = Record<string, unknown>;
type Source = NonNullable<EgressReference["source"]>;
export interface EgressTarget {
    /** Bump when transport or credential selection changes. Never put secrets here. */
    readonly version: string;
    readonly origin: string;
    readonly webSocket?: true;
    /** A row-bound driver must never be available through an ambient import. */
    readonly source?: Pick<Source, "objectType" | "property">;
}
export interface EgressGrant {
    readonly deployment: string;
    readonly node: string;
    readonly reference?: Pick<OntologyReference, "ontology" | "id">;
    readonly partition: RuntimePartition["Service"];
    readonly principal: Readonly<Record<string, unknown>>;
    readonly source?: Source;
}
/** Only trusted deployment code supplies transport and credentials. Preserve
 * the destination, redirect policy and cancellation signal when authenticating. */
export interface EgressProvider extends Omit<EgressTarget, "webSocket"> {
    /** The driver chooses authentication and subprotocols for the pinned WSS
     * endpoint. The host never hands the underlying socket to a handler. */
    readonly createWebSocket?: (
        url: string,
        grant: EgressGrant
    ) => Effect.Effect<
        {
            readonly socket: WebSocket;
            readonly check?: Effect.Effect<void, BackendError>;
        },
        BackendError,
        Scope.Scope
    >;
    readonly fetch: (
        request: Request,
        grant: EgressGrant
    ) => Effect.Effect<Response, BackendError, Scope.Scope>;
}

export interface OpenedEgress {
    readonly webSocket: (
        path: string
    ) => Effect.Effect<EffectEgressSocket<BackendError>, BackendError, Scope.Scope>;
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
interface HandlerInvocation {
    readonly parentObject?: ParentObject | null;
    readonly receiptScope: string;
    readonly receiptAccess: string;
    readonly context: Values;
    readonly imports: Readonly<Record<string, InvocationImport>>;
    /** Only the fixed imports get an ambient handle. */
    readonly egress?: Readonly<Record<string, ReturnType<OpenEgress>>>;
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

const denied = () => failure("NotFound", "Resource not found.");

// A visible handle is usable only at its declared property. Pin the binding
// from the receiving view, then let the issuer verify the actual row again.
function permitted(
    ir: OntologyIR,
    grants: readonly EgressProperty[],
    open?: OpenEgress
): OpenEgress | undefined {
    if (!open || !grants.length) return;
    const allowed = grants.flatMap((grant) => {
        const slots = egressTargets(ir, grant);
        return slots.size === 1 ? [{ ...grant, slot: [...slots][0] }] : [];
    });
    if (!allowed.length) return;
    return (ref, read) =>
        Schema.decodeUnknownEffect(SourcedEgressReference)(ref).pipe(
            Effect.mapError(denied),
            Effect.map(immutableDefinition),
            Effect.flatMap((value) =>
                allowed.some(
                    ({ objectType, property, slot }) =>
                        value.source.objectType === objectType &&
                        value.source.property === property &&
                        value.egress === slot
                )
                    ? open(value, read)
                    : Effect.fail(denied())
            )
        );
}

function limited(view: OntologyView, grants: readonly EgressProperty[], issuer?: string): OntologyView {
    const open = permitted(
        view.ir,
        grants.filter((g) => g.ontology === issuer),
        view.egress?.open
    );
    // Direct grants end here. Named issuers can be reached only through
    // public references below this import, never through a sibling import.
    const nested = grants.filter((g) => g.ontology && g.ontology !== issuer);
    return Object.freeze({
        ir: view.ir,
        context: view.context,
        backend: view.backend,
        ...(open && { egress: Object.freeze({ open }) }),
        open: follow(view.open, (child, id) => limited(child, nested, id)),
    });
}

function follow(
    open: NonNullable<HandlerInvocation["open"]>,
    select: (child: OntologyView, id: string) => OntologyView
): NonNullable<HandlerInvocation["open"]> {
    return (ref, read) =>
        Schema.decodeUnknownEffect(SourcedOntologyReference)(ref).pipe(
            Effect.mapError(denied),
            Effect.map(immutableDefinition),
            Effect.flatMap((value) => Effect.map(open(value, read), (child) => select(child, value.ontology)))
        );
}

/** Fixed imports and row-selected children both start a new public view. */
export function functionEgress(ir: OntologyIR, uses: readonly EgressUse[] = []) {
    const fixed = uses.filter((use) => typeof use === "string");
    const grants = uses.filter((use) => typeof use !== "string");
    const local = grants.filter((g) => !g.from);
    const imported = (view: OntologyView, name: string) =>
        limited(
            view,
            grants.filter((g) => g.from === name)
        );
    return <A>(run: Effect.Effect<A, BackendError>) =>
        Effect.flatMap(CurrentInvocation, (source) => {
            if (!source)
                return uses.length
                    ? Effect.fail(failure("InvalidConfiguration", "Function egress needs a host."))
                    : run;
            const selected: Record<string, ReturnType<OpenEgress>> = Object.create(null);
            for (const key of fixed) {
                if (!source.egress || !Object.hasOwn(source.egress, key))
                    return Effect.fail(
                        failure("InvalidConfiguration", "Missing egress binding " + key + ".")
                    );
                selected[key] = source.egress[key]!;
            }
            const imports = Object.fromEntries(
                Object.entries(source.imports).map(([name, binding]) => [
                    name,
                    binding.fixed
                        ? Object.freeze({
                              ...binding,
                              fixed: Object.freeze({
                                  reference: binding.fixed.reference,
                                  resolve: Effect.map(binding.fixed.resolve, (view) => imported(view, name)),
                              }),
                          })
                        : binding,
                ])
            );
            return Effect.provideService(
                run,
                CurrentInvocation,
                Object.freeze({
                    ...source,
                    imports: Object.freeze(imports),
                    egress: Object.freeze(selected),
                    openEgress: permitted(ir, local, source.openEgress),
                    open: source.open && follow(source.open, imported),
                })
            );
        });
}

/** Check the release's expected slots before running any user code. Fixed
 * imports are private capabilities. Serializing one discards its authority. */
export const bindInvocation = Effect.fnUntraced(function* (
    invocation: HandlerInvocation | undefined,
    requirements: ReleaseManifest["imports"],
    ontology?: OntologyIR,
    read?: (ref: OntologyReference | EgressReference) => ReferenceSnapshot | undefined
) {
    const local = new Map<OntologyReference, ResolveImport>();
    const env: Record<string, OntologyReference | EgressReference> = Object.create(null);
    const fixedEgress = new Map<EgressReference, ReturnType<OpenEgress>>();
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
            if (fixed) return fixed;
            const follow = invocation?.openEgress;
            if (!follow) return Effect.fail(missing());
            return Schema.decodeUnknownEffect(SourcedEgressReference)(ref).pipe(
                Effect.mapError(missing),
                Effect.map(immutableDefinition),
                Effect.flatMap((value) => follow(value, read?.(value)))
            );
        });
    return { env: Object.freeze(env), open, egress: Object.freeze({ open: openEgress }) };
});

type Selection = QueryDocument | AnyTypedQuery | Readonly<Record<string, AnyTypedQuery>>;
type Settings = { readonly inputs?: Values };
type Read = (document: QueryDocument, options?: Settings) => Effect.Effect<Values, BackendError>;
const classify = (cause: unknown) => classifyBackendFailure("executeFunction", cause);
const execution = Context.Reference<object | undefined>("@party-stack/ontology-backend/FunctionScope", {
    defaultValue: () => undefined,
});

/** The promise bridge owns its fibers. Both entry points expire before the
 * storage transaction ends, including imports opened in nested callbacks. */
export const executeModuleFunction = (
    manifest: ReleaseManifest,
    tx: OwnedReadTransaction,
    parameters: Values,
    handler: (params: Values, api: unknown) => unknown
) => {
    const token = {};
    return Effect.scoped(
        Effect.gen(function* () {
            const invocation = yield* CurrentInvocation;
            const context = invocation?.context ?? (yield* CurrentExecutionContext) ?? {};
            const ir = manifest.ontology;
            const lock = yield* Semaphore.make(1);
            const { env, open, egress } = yield* bindInvocation(invocation, manifest.imports, ir, (ref) => {
                const source = ref.source;
                return source
                    ? (policy) =>
                          lock.withPermits(1)(
                              tx.referenceRow
                                  ? tx.referenceRow(source.objectType, source.primaryKey, policy)
                                  : tx.get(source.objectType, source.primaryKey)
                          )
                    : undefined;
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
            const client = (
                schema: OntologyIR,
                caller: Values,
                read: Read,
                follow: OntologyView["open"],
                access: OntologyView["egress"]
            ): FunctionClient => {
                const query = (q: Selection, settings?: Settings) =>
                    borrow(
                        Effect.gen(function* () {
                            const typed = yield* Effect.try({
                                try: () => (isTypedQuery(q) ? compileQuery(q, { ir: schema }) : undefined),
                                catch: classify,
                            });
                            const data = yield* read(typed?.document ?? (q as QueryDocument), settings);
                            return typed ? typed.unwrap(data) : data;
                        })
                    );
                const child = (ref: OntologyReference) =>
                    borrow(
                        Effect.map(follow(ref), (view) =>
                            client(
                                view.ir,
                                view.context,
                                (doc, options) => view.backend.query(doc, options),
                                view.open,
                                view.egress
                            )
                        )
                    );
                const connect = (ref: EgressReference) =>
                    borrow(
                        Effect.map(
                            access?.open(ref) ?? Effect.fail(failure("NotFound", "Resource not found.")),
                            (remote) =>
                                Object.freeze({
                                    fetch: (path: string, options?: EgressRequest) =>
                                        borrow(remote.fetch(path, options)),
                                    webSocket: (path: string) =>
                                        borrow(
                                            Effect.map(remote.webSocket(path), (socket) =>
                                                Object.freeze({
                                                    send: (message: EgressMessage) =>
                                                        borrow(socket.send(message)),
                                                    receive: () => borrow(socket.receive()),
                                                    close: () => borrow(socket.close()),
                                                })
                                            )
                                        ),
                                })
                        )
                    );
                return Object.freeze({
                    context: caller,
                    egress: Object.freeze({
                        open: (ref: EgressReference) =>
                            run(
                                Effect.map(connect(ref), (remote) =>
                                    Object.freeze({
                                        fetch: (path: string, options?: EgressRequest) =>
                                            run(remote.fetch(path, options)),
                                        webSocket: (path: string) =>
                                            run(
                                                Effect.map(remote.webSocket(path), (socket) =>
                                                    Object.freeze({
                                                        send: (message: EgressMessage) =>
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
                        query,
                        egress: Object.freeze({ open: connect }),
                        open: (ref: OntologyReference) => Effect.map(child(ref), (next) => next.effect),
                    }),
                    query: (q: Selection, o?: Settings) => run(query(q, o)),
                    open: (ref: OntologyReference) => run(child(ref)),
                });
            };
            const ontology = client(
                ir,
                context,
                (document, options) =>
                    lock.withPermits(1)(
                        executeQuery(document, {
                            reader: { ...tx, ir },
                            context,
                            inputs: options?.inputs,
                        }).pipe(Effect.map((r) => r.value))
                    ),
                open,
                egress
            );
            const value = yield* Effect.try({
                try: () =>
                    handler(parameters, {
                        context,
                        env,
                        ontology,
                        parentObject: invocation?.parentObject ?? null,
                    }),
                catch: classify,
            });
            if (Effect.isEffect(value))
                return yield* Effect.mapError(
                    value as Effect.Effect<unknown, unknown, Scope.Scope>,
                    classify
                );
            return yield* Effect.tryPromise({ try: () => Promise.resolve(value), catch: classify });
        }).pipe(Effect.provideService(execution, token))
    );
};

interface FunctionClient {
    readonly context: Values;
    readonly egress: {
        readonly open: (ref: EgressReference) => Promise<EgressClient>;
    };
    readonly effect: {
        readonly egress: NonNullable<OntologyView["egress"]>;
        readonly query: (q: Selection, options?: Settings) => Effect.Effect<unknown, BackendError>;
        readonly open: (
            ref: OntologyReference
        ) => Effect.Effect<FunctionClient["effect"], BackendError, Scope.Scope>;
    };
    readonly query: (q: Selection, options?: Settings) => Promise<unknown>;
    readonly open: (ref: OntologyReference) => Promise<FunctionClient>;
}
