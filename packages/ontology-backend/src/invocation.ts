import { compileQuery, isTypedQuery } from "@party-stack/ontology-spec/query";
import { referenceTargets } from "@party-stack/ontology-spec/utils";
import { satisfiesModuleVersion } from "@party-stack/ontology-storage/module";
import { Context, Effect, FiberSet, Semaphore, type Scope } from "effect";
import { BackendError, classifyBackendFailure } from "./errors.js";
import { CurrentExecutionContext } from "./policy.js";
import { executeQuery } from "./query.js";
import type { OntologyBackendService } from "./index.js";
import type { OwnedReadTransaction } from "./owned.js";
import type {
    OntologyIR,
    OntologyReference,
    QueryDocument,
    ReleaseManifest,
} from "@party-stack/ontology-spec";
import type { AnyTypedQuery } from "@party-stack/ontology-spec/query";

type Values = Record<string, unknown>;
/** The visible schema can be narrower than the bound contract for a particular caller. */
export interface OntologyView {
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
    readonly receiptScope: string;
    readonly receiptAccess: string;
    readonly context: Values;
    readonly imports: Readonly<Record<string, InvocationImport>>;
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

/** Check the release's expected slots before running any user code. Fixed
 * imports are private capabilities. Serializing one discards its authority. */
export const bindInvocation = Effect.fnUntraced(function* (
    invocation: HandlerInvocation | undefined,
    requirements: ReleaseManifest["imports"],
    ontology?: OntologyIR,
    read?: (ref: OntologyReference) => ReferenceSnapshot | undefined
) {
    const local = new Map<OntologyReference, ResolveImport>();
    const env: Record<string, OntologyReference> = Object.create(null);
    const sourced = ontology && requirements ? referenceTargets(ontology) : undefined;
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
    const open: OntologyView["open"] = (ref) =>
        Effect.flatMap(CurrentInvocation, (active) => {
            if (active !== invocation) return Effect.fail(expired());
            return (
                local.get(ref) ??
                invocation?.open?.(ref, read?.(ref)) ??
                Effect.fail(failure("NotFound", "Resource not found."))
            );
        });
    return { env: Object.freeze(env), open };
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
            const { env, open } = yield* bindInvocation(invocation, manifest.imports, ir, (ref) => {
                const source = ref.source;
                return source
                    ? () =>
                          lock.withPermits(1)(
                              (tx.referenceRow ?? tx.get)(source.objectType, source.primaryKey)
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
                follow: OntologyView["open"]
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
                                view.open
                            )
                        )
                    );
                return Object.freeze({
                    context: caller,
                    effect: Object.freeze({
                        query,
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
                open
            );
            const value = yield* Effect.try({
                try: () => handler(parameters, { context, env, ontology }),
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
    readonly effect: {
        readonly query: (q: Selection, options?: Settings) => Effect.Effect<unknown, BackendError>;
        readonly open: (
            ref: OntologyReference
        ) => Effect.Effect<FunctionClient["effect"], BackendError, Scope.Scope>;
    };
    readonly query: (q: Selection, options?: Settings) => Promise<unknown>;
    readonly open: (ref: OntologyReference) => Promise<FunctionClient>;
}
