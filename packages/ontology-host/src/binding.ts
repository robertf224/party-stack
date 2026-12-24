import { referenceTargets } from "@party-stack/ontology-spec/utils";
import { contractId, satisfiesModuleVersion } from "@party-stack/ontology-storage/module";
import { Context, Effect, type Scope } from "effect";
import { failure } from "./deployments.js";
import type { Deployment } from "./deployments.js";
import type { BackendError, OntologyBackendService } from "@party-stack/ontology-backend";
import type {
    ContractIR,
    ModuleContract,
    ModuleImports,
    OntologyDefinition,
    OntologyIR,
    OntologyReference,
    OntologyReferenceTargets,
    TypedOntology,
} from "@party-stack/ontology-spec";
import type { RuntimePartition } from "@party-stack/runtime";

type Values = Record<string, unknown>;
type Principal<C extends ModuleContract> =
    ContractIR<C> extends TypedOntology<infer O extends OntologyDefinition>
        ? NonNullable<O["context"]>
        : Values;
const bound: unique symbol = Symbol.for("@party-stack/ontology-host/BoundOntology");
/** The visible schema can be narrower than the bound contract for a particular caller. */
export interface OntologyView {
    /** Follow a reference read through this view, retaining the authenticated caller. */
    readonly ontologies: {
        readonly open: (
            reference: OntologyReference
        ) => Effect.Effect<OntologyView, BackendError, Scope.Scope>;
    };
    readonly backend: OntologyBackendService;
    readonly ir: OntologyIR;
    readonly context: Values;
}
/** Only the host can grant a view suitable for serving to another client. */
export interface BoundOntology extends OntologyView {
    readonly [bound]: true;
    readonly ontologies: { readonly open: (reference: OntologyReference) => OpenOntology };
}
/** A public endpoint must never accidentally publish a raw provider with a
 * caller-supplied IR. Copying an old projection and swapping its backend loses
 * the marker. Trusted code can always explicitly configure an internal endpoint. */
export const boundOntology = (view: Omit<BoundOntology, typeof bound>): BoundOntology =>
    Object.freeze(Object.defineProperty(view, bound, { value: true })) as BoundOntology;
export const isBoundOntology = (view: unknown): view is BoundOntology =>
    typeof view === "object" &&
    view !== null &&
    Object.hasOwn(view, bound) &&
    Reflect.get(view, bound) === true;

/** A trusted provider can evaluate the caller's policy for the source row
 * inside its existing transaction. The host still verifies the property. */
export type ReferenceSnapshot = (ir: OntologyIR) => Effect.Effect<Values | undefined, BackendError>;
export type OpenOntology = Effect.Effect<BoundOntology, BackendError, Scope.Scope>;
/** Internal forwarding retains the outer check across read-through replicas. */
export type FollowReference = (
    reference: OntologyReference,
    outer?: Effect.Effect<void, BackendError>,
    read?: ReferenceSnapshot
) => OpenOntology;

/** A handle to exactly one installation and expected contract. Carries no deployment rights. */
export interface OntologyBinding<C extends ModuleContract = ModuleContract> {
    readonly get: (context: Principal<C>) => OpenOntology;
}
export interface Invocation {
    readonly deployment: Deployment;
    /** Stable, host-assigned node name within the deployment. */
    readonly node: string;
    readonly ontology: OntologyIR;
    /** Nearest enclosing reference, also available to this instance's private dependencies. */
    readonly reference?: Pick<OntologyReference, "ontology" | "id">;
    readonly context: Values;
    /** Original verified caller, even when the imported contract consumes less context. */
    readonly principal: Values;
}
export interface ProviderRequest extends Invocation {
    readonly partition: RuntimePartition["Service"];
}
export interface Provider {
    readonly version: string;
    /** Supply the backend to which the module's own policy and exports will be applied. */
    readonly open: (
        request: ProviderRequest
    ) => Effect.Effect<OntologyBackendService, BackendError, Scope.Scope>;
}
type ResolveImport = ReturnType<OntologyView["ontologies"]["open"]>;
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
    readonly context: Values;
    readonly imports: Readonly<Record<string, InvocationImport>>;
    /** Trusted transports can lend the provider's current read snapshot while the handler
     * waits. Only the host determines which source and policy queries to run. */
    readonly open?: (
        ref: OntologyReference,
        read?: ReferenceSnapshot
    ) => ReturnType<OntologyView["ontologies"]["open"]>;
}
export const CurrentInvocation = Context.Reference<HandlerInvocation | undefined>(
    "@party-stack/ontology-host/CurrentInvocation",
    { defaultValue: () => undefined }
);
type StoredTargets<IR> = string extends OntologyReferenceTargets<IR> ? never : OntologyReferenceTargets<IR>;
type ImportReferences<I extends ModuleImports, IR> = {
    readonly [K in Exclude<keyof I, StoredTargets<IR>>]: OntologyReference<ContractIR<I[K]>["id"] & string>;
};

/** Inside a handler, each fixed import is a private ontology reference.
 * Only the exact reference issued to this invocation grants access. A copied
 * value must independently pass the same source checks as a public handle.
 * The principal used for policies and sent to clients never gains these fields. */
export function moduleContext<const IR extends OntologyIR = OntologyIR, const I extends ModuleImports = {}>(
    module:
        | { readonly ontology: IR; readonly imports?: I }
        | { readonly ontology?: never; readonly imports: I }
) {
    return Effect.gen(function* () {
        const invocation = yield* CurrentInvocation;
        if (!invocation) return yield* failure("InvalidConfiguration", "No module invocation.");
        const local = new Map<OntologyReference, ResolveImport>();
        const imports: Record<string, OntologyReference> = Object.create(null);
        const sourced = module.ontology && module.imports ? referenceTargets(module.ontology) : undefined;
        for (const [slot, contract] of Object.entries<ModuleContract>(module.imports ?? {})) {
            const dependency = Object.hasOwn(invocation.imports, slot) && invocation.imports[slot];
            if (
                !dependency ||
                (dependency.fixed === undefined) !== (sourced?.has(slot) ?? false) ||
                dependency.contractId !== contractId(contract) ||
                ("ontology" in contract && !satisfiesModuleVersion(dependency.version, contract.version))
            )
                return yield* failure("InvalidConfiguration", "No matching module import " + slot + ".");
            if (!dependency.fixed) continue;
            imports[slot] = dependency.fixed.reference;
            local.set(dependency.fixed.reference, dependency.fixed.resolve);
        }
        const open: OntologyView["ontologies"]["open"] = (ref) =>
            Effect.flatMap(CurrentInvocation, (active) => {
                if (active !== invocation)
                    return Effect.fail(failure("SessionExpired", "This module invocation has ended."));
                return (
                    local.get(ref) ??
                    invocation.open?.(ref) ??
                    Effect.fail(failure("NotFound", "Resource not found."))
                );
            });
        return {
            context: invocation.context as Readonly<Principal<IR>>,
            imports: Object.freeze(imports) as ImportReferences<I, IR>,
            ontologies: Object.freeze({ open }),
        };
    });
}
