import { contractId } from "@party-stack/ontology-storage/module";
import { Context, Effect, type Scope } from "effect";
import { failure } from "./deployments.js";
import type { Deployment } from "./deployments.js";
import type { BackendError, OntologyBackendService } from "@party-stack/ontology-backend";
import type {
    ContractIR,
    ContractParams,
    ModuleContract,
    ModuleImports,
    OntologyDefinition,
    OntologyIR,
    OntologyReference,
    TypedOntology,
} from "@party-stack/ontology-spec";
import type { RuntimePartition } from "@party-stack/runtime";

type Values = Record<string, unknown>;
type Principal<C extends ModuleContract> =
    ContractIR<C> extends TypedOntology<infer O extends OntologyDefinition>
        ? NonNullable<O["context"]>
        : Values;
type Args<C> = C extends { readonly params: unknown } ? [params: ContractParams<C>] : [];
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

export type OpenOntology = Effect.Effect<BoundOntology, BackendError, Scope.Scope>;
/** Internal forwarding retains the outer check across read-through replicas. */
export type FollowReference = (
    reference: OntologyReference,
    outer?: Effect.Effect<void, BackendError>
) => OpenOntology;

/** A handle to exactly one installation and expected contract. Carries no deployment rights. */
export interface OntologyBinding<C extends ModuleContract = ModuleContract> {
    readonly get: (context: Principal<C>, ...args: Args<C>) => OpenOntology;
}
/** Dependency lookups inherit the caller. No lookup by deployment name, actor override or arbitrary path. */
export type ModuleBindings<
    I extends ModuleImports = ModuleImports,
    View extends OntologyView = OntologyView,
> = {
    readonly [K in keyof I]: {
        readonly contractId: string;
        readonly get: (...args: Args<I[K]>) => Effect.Effect<View, BackendError, Scope.Scope>;
    };
};
export interface Invocation {
    readonly deployment: Deployment;
    /** Stable, host-assigned node name within the deployment. */
    readonly node: string;
    readonly ontology: OntologyIR;
    readonly params: Readonly<Record<string, string | number | boolean>>;
    /** Nearest enclosing reference, also available to this instance's private dependencies. */
    readonly reference?: Pick<OntologyReference, "ontology" | "id">;
    readonly context: Values;
    /** Original verified caller, even when the imported contract consumes less context. */
    readonly principal: Values;
}
export interface ProviderRequest extends Invocation {
    readonly bindings: ModuleBindings<ModuleImports, BoundOntology>;
    readonly partition: RuntimePartition["Service"];
}
export interface Provider {
    readonly version: string;
    /** Supply the backend to which the module's own policy and exports will be applied. */
    readonly open: (
        request: ProviderRequest
    ) => Effect.Effect<OntologyBackendService, BackendError, Scope.Scope>;
}
/** Transport adapters supply only the imports of this invocation. */
export const CurrentModuleBindings = Context.Reference<ModuleBindings | undefined>(
    "@party-stack/ontology-host/CurrentModuleBindings",
    { defaultValue: () => undefined }
);
/** Native handlers read just their declared dependencies. The host sets the invocation at call time. */
export function moduleBindings<const I extends ModuleImports>(module: { readonly imports: I }) {
    return Effect.gen(function* () {
        const bindings = yield* CurrentModuleBindings;
        if (
            !bindings ||
            Object.entries(module.imports).some(
                ([slot, contract]) =>
                    !Object.hasOwn(bindings, slot) || bindings[slot]?.contractId !== contractId(contract)
            )
        )
            return yield* failure("InvalidConfiguration", "No matching module invocation.");
        return Object.freeze(
            Object.fromEntries(Object.keys(module.imports).map((slot) => [slot, bindings[slot]!]))
        ) as ModuleBindings<I>;
    });
}
