import {
    bindInvocation,
    CurrentInvocation,
    type OntologyView,
    type ReferenceSnapshot,
} from "@party-stack/ontology-backend/owned";
import { handlerIdentity } from "@party-stack/ontology-spec/utils";
export {
    CurrentInvocation,
    type OntologyView,
    type ReferenceSnapshot,
    type InvocationImport,
} from "@party-stack/ontology-backend/owned";
import { contractId } from "@party-stack/ontology-storage/module";
import { Effect, type Scope } from "effect";
import { failure } from "./deployments.js";
import type { AdapterResult } from "./adapterResult.js";
import type { Deployment } from "./deployments.js";
import type { BackendError, OntologyBackendService } from "@party-stack/ontology-backend";
import type { OntologyDescription } from "@party-stack/ontology-backend/description";
import type {
    ContractIR,
    ModuleContract,
    ModuleExports,
    ModuleImports,
    OntologyDefinition,
    OntologyIR,
    OntologyReference,
    ParentObject,
    ModuleEnvironment,
    TypedOntology,
} from "@party-stack/ontology-spec";
import type { RuntimePartition } from "@party-stack/runtime";

type Values = Record<string, unknown>;
type Principal<C extends ModuleContract> =
    ContractIR<C> extends TypedOntology<infer O extends OntologyDefinition>
        ? NonNullable<O["context"]>
        : Values;
const bound: unique symbol = Symbol.for("@party-stack/ontology-host/BoundOntology");
/** Only the host can grant a view suitable for serving to another client. */
export interface BoundOntology extends OntologyView {
    readonly [bound]: true;
    /** Immutable identity of the active installed graph. A projected view never exposes the graph itself. */
    readonly release?: { readonly id: string; readonly generation: number };
    /** A separately authorized ontology from this installation. It is
     * absent from ordinary domain RPCs and application projections. */
    readonly openExport: (contract: OntologyIR) => OpenOntology;
    /** Serve a closed app-specific selection of this already authorized instance. */
    readonly projected: (selection: ModuleExports) => OpenOntology;
    readonly replicaIdentity?: OntologyDescription["replicaIdentity"];
    readonly open: (reference: OntologyReference) => OpenOntology;
}
/** A public endpoint must never accidentally publish a raw provider with a
 * caller-supplied IR. Copying an old projection and swapping its backend loses
 * the marker. Trusted code can always explicitly configure an internal endpoint. */
export type BoundView = Omit<BoundOntology, typeof bound | "projected" | "openExport"> &
    Partial<Pick<BoundOntology, "openExport">>;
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
    outer?: Effect.Effect<void, BackendError>,
    read?: ReferenceSnapshot
) => OpenOntology;

/** A handle to exactly one installation and expected contract. Carries no deployment rights. */
export interface OntologyBinding<C extends ModuleContract = ModuleContract> {
    /** Trusted authentication boundary. The host keeps the verified user
     * even when the public ontology does not declare a user field. */
    readonly get: (
        context: Principal<C> & {
            readonly user?: import("@party-stack/ontology-spec/utils").UserId;
        }
    ) => OpenOntology;
}
export interface Invocation {
    readonly deployment: Deployment;
    readonly parentObject: ParentObject | null;
    /** Stable, host-assigned node name within the deployment. */
    readonly node: string;
    readonly ontology: OntologyIR;
    /** Nearest enclosing reference, also available to this instance's private dependencies. */
    readonly reference?: Pick<OntologyReference, "ontology" | "id">;
    readonly context: Values;
    /** Original verified caller, even when the imported contract consumes less context. */
    readonly principal: Values;
}
export interface InstanceRequest extends Invocation {
    readonly partition: RuntimePartition["Service"];
}
/** Open only handles issued to this adapter or obtained from an authorized view. */
export type AdapterRequest = Omit<InstanceRequest, "context" | "ontology"> & {
    readonly user?: string | number;
    readonly session: Readonly<Values>;
    readonly definition: OntologyIR;
    readonly dynamic?: true;
} & Pick<Effect.Success<ReturnType<typeof bindInvocation>>, "open" | "egress"> & {
        /** Only declared parameters and issued imports, after validation. */
        readonly env: Readonly<Record<string, unknown>>;
    };
/** A provider serving an installed module uses its verified release as
 * the version. Other providers supply an opaque version. */
export type BackendAdapter = (
    | { readonly version: string; readonly release?: never }
    | { readonly release: import("@party-stack/ontology-spec").ModuleRelease; readonly version?: never }
) & {
    /** Supply the backend to which the module's own policy and exports will be applied. */
    readonly open: (request: AdapterRequest) => Effect.Effect<AdapterResult, BackendError, Scope.Scope>;
};
/** Low-level adapters may need to open imports from an Effect callback.
 * Module functions receive the same references in env directly.
 * Only the exact reference issued to this invocation grants access. A copied
 * value must independently pass the same source checks as a public handle.
 * The principal used for policies and sent to clients never gains these fields. */
export function providerEnvironment<
    const IR extends OntologyIR = OntologyIR,
    const I extends ModuleImports = {},
>(
    module:
        | { readonly ontology: IR; readonly imports?: I }
        | { readonly ontology?: never; readonly imports: I }
) {
    return Effect.gen(function* () {
        const invocation = yield* CurrentInvocation;
        if (!invocation) return yield* failure("InvalidConfiguration", "No module invocation.");
        const imports = Object.fromEntries(
            Object.entries<ModuleContract>(module.imports ?? {}).map(([slot, contract]) => [
                slot,
                {
                    contract: contractId(contract),
                    ...("ontology" in contract && { version: contract.range }),
                },
            ])
        );
        const { env, open, egress } = yield* bindInvocation(invocation, {
            requirements: imports,
            ontology: module.ontology,
        });
        return {
            parentObject: invocation.parentObject ?? null,
            ...handlerIdentity(invocation.context),
            env: env as ModuleEnvironment<I, IR>,
            egress,
            open,
        };
    });
}
