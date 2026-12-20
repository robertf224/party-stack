import { cloneDefinition } from "./ir/clone.js";
import type { Expression, OntologyIR } from "./ir/index.js";

/** One immutable, named contract. Versions may be names or content IDs. */
export interface OntologyRevision {
    readonly revision: string;
    readonly ontology: OntologyIR;
}

export type FieldTransforms = Readonly<Record<string, Expression>>;

/** One reviewed edge. The target is the next edge's source or the enclosing release.
 * Expressions name target fields and read the previous row or invocation. Unmentioned
 * fields carry over by identity. No removal is inferred from an absent field. */
export interface OntologyTransition {
    readonly id: string;
    readonly from: OntologyRevision;
    readonly rows?: Readonly<Record<string, FieldTransforms>>;
    /** Explicitly retire old row data. This prevents automatic reverse projection. */
    readonly dropProperties?: Readonly<Record<string, readonly string[]>>;
    readonly dropObjects?: readonly string[];
    /** Keyed by source action. An explicit mapping attests to semantic compatibility
     * beyond the compiler's proof for simple declarative assignments. */
    readonly actions?: Readonly<Record<string, FieldTransforms | false>>;
}

/** Desired access paths. Providers choose the physical names, layout and build strategy. */
export type ModuleIndex = { readonly name: string; readonly objectType: string } & (
    | { readonly kind: "ordered"; readonly properties: readonly string[] }
    | { readonly kind: "membership" | "size"; readonly property: string }
);

export type FunctionBinding =
    | { readonly artifact: string; readonly export: string; readonly external?: never }
    | { readonly external: string; readonly artifact?: never; readonly export?: never };

/** Deployment pins code independently from the schema. A release can change either.
 * External requirements are resolved by the host. The definition stays portable. */
export interface OntologyModule extends OntologyRevision {
    readonly transitions?: readonly OntologyTransition[];
    readonly indexes?: readonly ModuleIndex[];
    readonly implementation?: {
        readonly id: string;
        readonly functions?: Readonly<Record<string, FunctionBinding>>;
    };
}

/** Snapshot authored data before signatures, compatibility proofs or storage can depend on it. */
export function defineModule<const M extends OntologyModule>(module: M): M {
    const snapshot = cloneDefinition(module);
    const freeze = (value: unknown) => {
        if (!value || typeof value !== "object" || Object.isFrozen(value)) return;
        if (Array.isArray(value) || [null, Object.prototype].includes(Object.getPrototypeOf(value))) {
            Object.freeze(value);
            for (const v of Object.values(value)) freeze(v);
        }
    };
    freeze(snapshot);
    return snapshot;
}
