import { cloneDefinition } from "./ir/clone.js";
import type { OntologyIR } from "./ir/index.js";
import type { RecordExpression } from "./records.js";

/** One immutable, named contract. Versions may be names or content IDs. */
export interface OntologyRevision {
    readonly revision: string;
    readonly ontology: OntologyIR;
}

/** A step from a retained schema to the next migration's source or the module's schema.
 * Keys are source names. By default, compatible fields follow stable identity. A
 * projection produces the entire next record. Use false to retire an object or
 * block old invocations of an action. Neither decision is inferred from omission. */
export interface OntologyMigration {
    readonly id: string;
    readonly from: OntologyRevision;
    /** When generated, pin the target so reordering or editing history fails closed. */
    readonly to?: string;
    readonly objects?: Readonly<Record<string, RecordExpression | false>>;
    readonly actions?: Readonly<Record<string, RecordExpression | false>>;
}

/** Desired access paths. Providers choose the physical names, layout and build strategy. */
export type ModuleIndex = { readonly name: string; readonly objectType: string } & (
    | { readonly kind: "ordered"; readonly properties: readonly string[] }
    | { readonly kind: "membership" | "size"; readonly property: string }
);

/** Implementation sources provided by the author. JavaScript is one bundled
 * ECMAScript module. A host import is always pinned to a provider version. */
export type FunctionSource =
    | {
          readonly javascript: string;
          readonly export?: string;
          readonly external?: never;
          readonly version?: never;
      }
    | {
          readonly external: string;
          readonly version: string;
          readonly javascript?: never;
          readonly export?: never;
      };

export interface OntologyModule<IR extends OntologyIR = OntologyIR> {
    readonly ontology: IR;
    /** Optional schema identifier for existing installations. Derived by default. */
    readonly revision?: string;
    readonly migrations?: readonly OntologyMigration[];
    readonly indexes?: readonly ModuleIndex[];
    readonly functions?: Readonly<Record<string, FunctionSource>>;
}
export type FunctionBinding =
    | {
          readonly artifact: string;
          readonly export: string;
          readonly external?: never;
          readonly version: string;
      }
    | {
          readonly external: string;
          readonly version: string;
          readonly artifact?: never;
          readonly export?: never;
      };

/** Deployment pins code independently from the schema. A release can change either.
 * External requirements are resolved by the host. The definition stays portable. */
export interface ReleaseManifest extends OntologyRevision {
    readonly migrations?: readonly OntologyMigration[];
    readonly indexes?: readonly ModuleIndex[];
    readonly implementation?: {
        readonly id: string;
        readonly functions?: Readonly<Record<string, FunctionBinding>>;
    };
}

/** The manifest travels with a replica. Only a deployment needs the artifact bundle. */
export interface ModuleRelease<IR extends OntologyIR = OntologyIR> {
    readonly id: string;
    readonly manifest: ReleaseManifest & {
        readonly ontology: IR;
        readonly implementation: {
            readonly id: string;
            readonly functions: Readonly<Record<string, FunctionBinding>>;
        };
    };
    readonly artifacts: Readonly<Record<string, string>>;
}

/** Snapshot authored data before signatures, compatibility proofs or storage can depend on it. */
export function defineModule<const M extends OntologyModule>(module: M): M {
    return immutableDefinition(module);
}

export function immutableDefinition<M>(module: M): M {
    const snapshot = cloneDefinition(module);
    const freeze = (value: unknown) => {
        if (!value || typeof value !== "object" || Object.isFrozen(value)) return;
        if (Array.isArray(value) || [null, Object.prototype].includes(Object.getPrototypeOf(value))) {
            for (const [key, item] of Object.entries(value)) {
                // Freezing a Date, Map or Set leaves its internal data mutable.
                // Never expose the copy that was used to identify this release.
                if (item instanceof Map || item instanceof Set || item instanceof Date) {
                    Object.defineProperty(value, key, {
                        enumerable: true,
                        get: () => cloneDefinition(item),
                    });
                } else freeze(item);
            }
            Object.freeze(value);
        }
    };
    freeze(snapshot);
    return snapshot;
}
