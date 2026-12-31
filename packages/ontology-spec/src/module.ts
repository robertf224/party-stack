import {
    checkedGrants,
    checkedEgressLimits,
    type FunctionEgress,
    type EgressBinding,
    type EgressRequirement,
} from "./egress.js";
import { cloneDefinition } from "./ir/clone.js";
import { inputReferences, exprIr, type Expr, type Ref } from "./query/typed.js";
import {
    type ModuleObjects,
    type ObjectDeclarations,
    type DeclareObject,
    type CheckObjectGroups,
} from "./subscriptions.js";
import type { ActionTransaction, StateActionContext } from "./action.js";
import type { TypedOntology } from "./author.js";
import type { FunctionContext, OntologyClient, EffectOntologyClient } from "./client.js";
import type { ModuleComposition, ModuleImports, PackagedModule } from "./composition.js";
import type { OntologyIR, Expression, TypeDef } from "./ir/index.js";
import type { OntologyDefinition, ObjectOf, PrimaryKeyOf } from "./model.js";
import type { PrivateSource, PrivateImplementation } from "./privateAction.js";
import type { RecordExpression } from "./records.js";
import type { Effect, Scope, Stream } from "effect";

/** One immutable, named contract. Versions may be names or content IDs. */
export interface OntologyRevision {
    readonly revision: string;
    readonly ontology: OntologyIR;
}

/** Independent lineage retained by an authority assembled with owned(compose(...)).
 * A release stores each constituent history once, regardless of how many
 * combinations have been installed. */
export type ComponentHistories = Readonly<
    Record<
        string,
        {
            readonly ontology: OntologyIR;
            readonly revision?: string;
            readonly migrations?: readonly OntologyMigration[];
        }
    >
>;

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
type AccessPath = { readonly objectType: string } & (
    | { readonly kind: "ordered"; readonly expressions: readonly Expression[] }
    | { readonly kind: "membership"; readonly expression: Expression }
);
export type ModuleIndex = { readonly name: string } & AccessPath;
type IndexScope<O extends OntologyDefinition> = {
    ordered<N extends keyof O["objectTypes"] & string>(
        objectType: N,
        keys: (
            row: Ref<O["objectTypes"][NoInfer<N>]["properties"]>
        ) => readonly [Expr<unknown, "row">, ...Expr<unknown, "row">[]]
    ): AccessPath;
    membership<N extends keyof O["objectTypes"] & string>(
        objectType: N,
        elements: (
            row: Ref<O["objectTypes"][NoInfer<N>]["properties"]>
        ) => Expr<readonly unknown[] | undefined, "row">
    ): AccessPath;
};
type IndexFactory<IR> =
    IR extends TypedOntology<infer O extends OntologyDefinition>
        ? (scope: IndexScope<O>) => Record<string, AccessPath>
        : never;

function indexScope<O extends OntologyDefinition>(ir: OntologyIR): IndexScope<O> {
    function row<N extends keyof O["objectTypes"] & string>(name: N) {
        const object = ir.objectTypes.find((t) => t.name === name);
        if (!object) throw new TypeError("Unknown index object type " + name);
        return inputReferences<O["objectTypes"][N]["properties"]>(object.properties.map((p) => p.name));
    }
    return {
        ordered: (objectType, keys) => ({
            objectType,
            kind: "ordered",
            expressions: keys(row(objectType)).map((e) => e[exprIr]),
        }),
        membership: (objectType, elements) => ({
            objectType,
            kind: "membership",
            expression: elements(row(objectType))[exprIr],
        }),
    };
}

/** An ES module can import self-contained Wasm libraries. Package their
 * canonical base64 bytes alongside its source, in content order. The host
 * links them as compiled modules, without adding permissions or handlers. */
export type JavaScriptArtifact =
    | string
    | {
          readonly source: string;
          readonly wasm: readonly string[];
      };

/** Implementation sources provided by the author. JavaScript is one bundled
 * ECMAScript module. A host import is always pinned to a provider version. */
export type FunctionSource =
    | {
          readonly javascript: JavaScriptArtifact;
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

/** JavaScript may return edits from a read-only snapshot, share the action's
 * transaction, or perform external effects between short transactions. Only
 * the last two modes can open state owned by their implementation. */
export type ActionMode = "edits" | "atomic" | "effect";
type StateAccess = {
    readonly mode: "atomic" | "effect";
    /** Requires installation by this account. The caller and run-as
     * account are independently authorized for the action. */
    readonly runAs?: string | number;
    readonly egress?: readonly string[];
    /** Named post-commit export for best-effort cleanup by an atomic action. */
    readonly afterCommit?: string;
};
export type JavaScriptActionSource = StateAccess & {
    readonly javascript: JavaScriptArtifact;
    readonly export?: string;
};
export type ActionSource = FunctionSource | PrivateSource | JavaScriptActionSource;
export type ActionBinding =
    | ({ readonly kind: "javascript"; readonly artifact: string; readonly export: string } & (
          | { readonly mode: "edits" }
          | StateAccess
      ))
    | { readonly kind: "external"; readonly external: string; readonly version: string }
    | {
          readonly artifact: string;
          readonly kind: "private";
          readonly activity: string;
          readonly export?: never;
      };

export function usesActionState(
    binding: ActionBinding | undefined
): binding is Extract<ActionBinding, StateAccess> {
    return binding?.kind === "javascript" && binding.mode !== "edits";
}
type ActionArtifact = Omit<JavaScriptActionSource, "egress"> & { readonly imports?: Grants };

export interface OntologyImplementation<IR extends OntologyIR = OntologyIR> {
    readonly imports?: ModuleImports;
    readonly version?: string;
    readonly ontology: IR;
    /** Optional schema identifier for existing installations. Derived by default. */
    readonly revision?: string;
    readonly migrations?: readonly OntologyMigration[];
    readonly components?: ComponentHistories;
    readonly indexes?: readonly ModuleIndex[];
    readonly objects?: ModuleObjects;
    /** Fixed destinations for each handler's environment. Saved connections use the caller's view. */
    readonly egress?: FunctionEgress;
    readonly functions?: Readonly<Record<string, FunctionSource>>;
    /** An authoritative handler replaces the action's portable program on
     * the owner. Replicas can still run the latter as a prediction. */
    readonly actionTypes?: Readonly<Record<string, ActionSource>>;
}
export type FunctionBinding = { readonly egress?: readonly string[] } & (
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
      }
);

/** Deployment pins code independently from the schema. A release can change either.
 * External requirements are resolved by the host. The definition stays portable. */
export interface ReleaseManifest extends OntologyRevision {
    /** Logical package versions and contract fingerprints. The lockfile
     * selects exact releases independently of installation and storage. */
    readonly version?: string;
    readonly imports?: Readonly<
        Record<
            string,
            {
                /** The public identity lets an installer display and match a packaged import.
                 * Older releases and local anonymous contracts only have the fingerprint. */
                readonly type?: Extract<TypeDef, { kind: "ontologyReference" }>;
                readonly contract: string;
                readonly version?: string;
                /** A closed read contract can be derived from a parent after packaging.
                 * Keep only its field names. The contract fingerprint checks the resulting types. */
                readonly object?: {
                    readonly id: string;
                    readonly name: string;
                    readonly properties: readonly string[];
                };
            }
        >
    >;
    readonly migrations?: readonly OntologyMigration[];
    readonly components?: ComponentHistories;
    readonly indexes?: readonly ModuleIndex[];
    readonly objects?: ModuleObjects;
    readonly implementation?: {
        readonly id: string;
        readonly functions?: Readonly<Record<string, FunctionBinding>>;
        readonly actionTypes?: Readonly<Record<string, ActionBinding>>;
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
    readonly artifacts: Readonly<Record<string, JavaScriptArtifact>>;
}

/** The host calls implementations with validated parameter values, including attachment handles. */
type FunctionResult<T> = T | Promise<T> | Effect.Effect<T, unknown, Scope.Scope>;
export type FunctionHandlers<
    IR extends TypedOntology,
    I extends ModuleImports = {},
    E extends FunctionEgress = {},
> = {
    readonly [K in keyof IR["Type"]["functions"]]: (
        parameters: IR["Type"]["functions"][K]["parameters"],
        invocation: FunctionContext<IR, I, K extends keyof E ? E[K] : []>
    ) => IR["Type"]["functions"][K] extends { stream: true }
        ? | AsyncIterable<IR["Type"]["functions"][K]["returnType"]>
          | Stream.Stream<IR["Type"]["functions"][K]["returnType"], unknown, Scope.Scope>
        : FunctionResult<IR["Type"]["functions"][K]["returnType"]>;
};

/** Reads see the same authorized snapshot as the action. Only the owner
 * validates and applies the returned edits. No storage or network handle crosses
 * the execution boundary. */
export interface ActionContext<O extends OntologyDefinition> {
    readonly context: Readonly<NonNullable<O["context"]>>;
    readonly ontology: Pick<OntologyClient<O>, "query" | "context"> & {
        readonly effect: Pick<EffectOntologyClient<O>, "query">;
    };
}
export type ActionEdit<O extends OntologyDefinition> = {
    [T in keyof O["objectTypes"] & string]:
        | { readonly kind: "create"; readonly objectType: T; readonly value: ObjectOf<O, T> }
        | {
              readonly kind: "update";
              readonly objectType: T;
              readonly key: PrimaryKeyOf<O, T>;
              readonly changes: Partial<Omit<ObjectOf<O, T>, O["objectTypes"][T]["primaryKey"]>>;
          }
        | { readonly kind: "delete"; readonly objectType: T; readonly key: PrimaryKeyOf<O, T> };
}[keyof O["objectTypes"] & string];
type ActionOutput<O extends OntologyDefinition, R> = {
    readonly edits: readonly ActionEdit<O>[];
} & (void extends R ? { readonly result?: R } : { readonly result: R });
export type ActionHandlers<O extends OntologyDefinition> = {
    readonly [K in keyof O["actionTypes"]]?: (
        parameters: O["actionTypes"][K]["parameters"],
        invocation: ActionContext<O>
    ) => FunctionResult<ActionOutput<O, O["actionTypes"][K]["returnType"]>>;
};
type Actions<IR extends OntologyIR> =
    IR extends TypedOntology<infer O extends OntologyDefinition>
        ? ActionTypes<O>
        : Readonly<Record<string, ActionSource>>;
/** Use a bare function for snapshot reads and edits. Use an explicit mode
 * when the handler needs a transaction or must contact another system. */
type ActionTypes<O extends OntologyDefinition, G extends FunctionImports = {}> = {
    readonly [K in keyof O["actionTypes"]]?:
        | FunctionSource
        | PrivateSource
        | ActionArtifact
        | InlineAction<O, K, K extends keyof G ? G[K] : {}>
        | ActionHandlers<O>[K]
        | PrivateImplementation<
              O,
              O["actionTypes"][K]["parameters"],
              O["actionTypes"][K]["returnType"],
              O["actionTypes"][K] extends { objectParameters: infer T } ? T : {}
          >;
};
type InlineAction<O extends OntologyDefinition, K extends keyof O["actionTypes"], G> = {
    readonly runAs?: string | number;
} & (
    | {
          readonly mode: "effect";
          readonly imports?: G & Grants;
          readonly run: (
              parameters: O["actionTypes"][K]["parameters"],
              ctx: Omit<StateActionContext<O, keyof G & string>, "afterCommit">
          ) => FunctionResult<O["actionTypes"][K]["returnType"]>;
          readonly afterCommit?: never;
      }
    | {
          readonly mode: "atomic";
          readonly imports?: G & Grants;
          readonly run: (
              parameters: O["actionTypes"][K]["parameters"],
              ctx: Omit<StateActionContext<O>, "env" | "waitFor">
          ) => FunctionResult<O["actionTypes"][K]["returnType"]>;
          /** Receives the value passed to ctx.afterCommit only after a successful commit. */
          readonly afterCommit?: (
              data: unknown,
              ctx: Omit<
                  StateActionContext<O, keyof G & string>,
                  "afterCommit" | "waitFor" | "transaction"
              > & {
                  readonly transaction: <T>(
                      read: (state: Pick<ActionTransaction<O>, "get" | "query">) => Promise<T>
                  ) => Promise<T>;
              }
          ) => FunctionResult<void>;
      }
);

/** Inline code is bundled into a JavaScript action before a release can be built. */
export type InlineActionSource = Omit<StateAccess, "afterCommit"> & {
    readonly run: (...args: never[]) => unknown;
    readonly afterCommit?: (...args: never[]) => unknown;
};
type Grants = Readonly<Record<string, EgressBinding | EgressRequirement>>;
type FunctionImports = Readonly<Record<string, unknown>>;
type GrantNames<G extends FunctionImports> = { [K in keyof G]: readonly (keyof G[K] & string)[] };
type Sources<IR extends OntologyIR, I extends ModuleImports, G extends FunctionImports> =
    IR extends TypedOntology<infer O extends OntologyDefinition>
        ? {
              readonly [K in keyof O["functions"]]:
                  | FunctionSource
                  | FunctionHandlers<TypedOntology<O>, I, {}>[K]
                  | {
                        readonly imports: K extends keyof G ? G[K] & Grants : Grants;
                        readonly run:
                            | FunctionSource
                            | FunctionHandlers<TypedOntology<O>, I, GrantNames<G>>[K];
                    };
          }
        : Readonly<Record<string, FunctionSource>>;

/** Functions may be authored inline in a source module. Only compiled sources can enter a release. */
type SourceModule<
    IR extends OntologyIR,
    I extends ModuleImports = ModuleImports,
    G extends FunctionImports = FunctionImports,
> = ModuleComposition<IR> &
    Omit<OntologyImplementation<IR>, "functions" | "actionTypes" | "indexes" | "objects" | "egress"> & {
        readonly release?: never;
        readonly indexes?: readonly ModuleIndex[] | IndexFactory<IR>;
        readonly objects?: ObjectDeclarations<IR>;
        readonly functions?: Sources<IR, I, G>;
        readonly actionTypes?: Actions<IR>;
    };

export type ModuleInput<IR extends OntologyIR> = SourceModule<IR> | PackagedModule<IR>;

type ImportsOf<M> = M extends { functions: infer F }
    ? {
          [K in keyof F as F[K] extends { imports: Grants } ? K : never]: F[K] extends {
              imports: infer G extends Grants;
          }
              ? G
              : never;
      }
    : {};
type ActionImports<M> = M extends { actionTypes: infer A }
    ? { [K in keyof A]: A[K] extends { mode: string; imports: infer G extends Grants } ? G : never }[keyof A]
    : never;
type HandlerImports<M> = ImportsOf<M>[keyof ImportsOf<M>] | ActionImports<M>;
type GrantKeys<G, T> = G extends object
    ? { [K in keyof G]: G[K] extends T ? K : never }[keyof G] & string
    : never;
type DeclaredGrants<M, T, K extends string> = [GrantKeys<HandlerImports<M>, T>] extends [never]
    ? {}
    : { readonly [P in K]: Readonly<Record<GrantKeys<HandlerImports<M>, T>, T>> };
type DefinedModule<M> = DeclaredGrants<M, EgressBinding, "bindings"> &
    DeclaredGrants<M, EgressRequirement, "parameters"> &
    (keyof ImportsOf<M> extends never ? {} : { readonly egress: GrantNames<ImportsOf<M>> }) & {
        [K in keyof M]: K extends "objects"
            ? M[K] extends ModuleObjects
                ? M[K]
                : ModuleObjects
            : K extends "indexes"
              ? readonly ModuleIndex[]
              : K extends "functions"
                ? {
                      [F in keyof M[K]]: M[K][F] extends { run: infer R } ? R : M[K][F];
                  }
                : K extends "actionTypes"
                  ? {
                        [A in keyof M[K]]: M[K][A] extends { compile: unknown }
                            ? PrivateSource
                            : M[K][A] extends { run: CallableFunction; mode: string }
                              ? Omit<M[K][A], "imports"> & { readonly egress?: readonly string[] }
                              : M[K][A] extends { mode: string; imports: Grants }
                                ? JavaScriptActionSource
                                : M[K][A];
                    }
                  : M[K];
    };
function declareObjects<IR extends OntologyIR>(ir: IR, build: (declare: DeclareObject<IR>) => void) {
    const keys = new Map(ir.objectTypes.map((t) => [t.name, t.primaryKey]));
    const rows: Record<string, Record<string, unknown>[]> = Object.create(null);
    const object = (type: string, value: Record<string, unknown>) => {
        const key = keys.get(type);
        if (!key) throw new TypeError("Unknown managed object type " + type);
        const id = value[key];
        if (typeof id !== "string" && typeof id !== "number")
            throw new TypeError("Expected managed object key " + key);
        (rows[type] ??= []).push(value);
        return id;
    };
    const result: unknown = build(object as DeclareObject<IR>);
    if (result && typeof result === "object" && "then" in result)
        throw new TypeError("Managed declarations must run synchronously during assembly.");
    return rows;
}

/** Snapshot authored data before signatures, compatibility proofs or storage can depend on it. */
export function implementation<const IR extends OntologyIR, const M extends PackagedModule<NoInfer<IR>>>(
    module: { readonly release: ModuleRelease<IR> } & M &
        Record<Exclude<keyof M, keyof PackagedModule>, never>
): M;
export function implementation<const IR extends OntologyIR>(ontology: IR): { readonly ontology: IR };
export function implementation<
    const IR extends OntologyIR & { readonly Type?: OntologyDefinition },
    const I extends ModuleImports = {},
    const G extends FunctionImports = {},
    const A extends FunctionImports = {},
    const M extends Omit<SourceModule<NoInfer<IR>, NoInfer<I>, NoInfer<G>>, "ontology" | "actionTypes"> & {
        readonly actionTypes?: ActionTypes<NonNullable<IR["Type"]>, NoInfer<A>>;
    } = {},
>(
    ontology: IR,
    parts: Omit<
        SourceModule<NoInfer<IR>>,
        "ontology" | "actionTypes" | "functions" | "objects" | "indexes" | "imports"
    > & {
        readonly imports?: I;
        readonly indexes?: readonly ModuleIndex[] | IndexFactory<NoInfer<IR>>;
        readonly objects?: ObjectDeclarations<IR> & CheckObjectGroups<NoInfer<M["objects"]>>;
        readonly functions?: Sources<IR, NoInfer<I>, NoInfer<G>> & {
            [K in keyof G]:
                | { readonly imports: G[K]; readonly run: unknown }
                | FunctionSource
                | CallableFunction;
        };
        readonly actionTypes?: ActionTypes<NonNullable<IR["Type"]>, NoInfer<A>> & {
            [K in keyof A]:
                | { readonly imports?: A[K] }
                | FunctionSource
                | PrivateSource
                | CallableFunction
                | { readonly compile: unknown };
        } & Record<Exclude<keyof NonNullable<M["actionTypes"]>, keyof Actions<IR>>, never>;
    } & M &
        Record<Exclude<keyof M, keyof SourceModule<IR>>, never>
): NoInfer<DefinedModule<M>> & { readonly ontology: IR };
export function implementation<IR extends OntologyIR>(
    target: PackagedModule<IR> | IR,
    parts?: Omit<SourceModule<IR>, "ontology">
) {
    if ("release" in target) return immutableDefinition(target);
    const module = { ...parts, ontology: target } as SourceModule<IR>;
    if ("egress" in module) throw new TypeError("Declare imports on the function that uses them.");
    const { indexes, objects: declarations, actionTypes, ...rest } = module;
    const bindings: Record<string, EgressBinding> = Object.create(null);
    const parameters: Record<string, EgressRequirement> = Object.create(null);
    const permissions: Record<string, readonly string[]> = Object.create(null);
    for (const [name, spec] of Object.entries(module.functions ?? {})) {
        if (!spec || typeof spec !== "object" || !("imports" in spec)) continue;
        if (!spec.imports || typeof spec.imports !== "object" || !("run" in spec))
            throw new TypeError("Expected an implementation with function imports.");
        permissions[name] = bind(spec.imports as Grants);
    }
    function bind(imports: Grants) {
        const names = Object.keys(imports).sort();
        if (!names.length) throw new TypeError("Expected an import.");
        for (const [slot, grant] of Object.entries(imports)) {
            // A function or action sees the same capability either way. A
            // concrete grant binds at build time, a reference binds at open.
            const ref = grant && typeof grant === "object" && "ir" in grant;
            if (ref && (grant.ir.kind !== "egressReference" || !slot.trim() || slot.trim() !== slot))
                throw new TypeError("Expected an egress reference import.");
            const value = ref
                ? { ir: grant.ir, limits: checkedEgressLimits(grant.limits) }
                : checkedGrants({ [slot]: grant })[slot]!;
            const prior = bindings[slot] ?? parameters[slot];
            if (
                prior &&
                (JSON.stringify(prior) !== JSON.stringify(value) ||
                    ("handler" in prior &&
                        prior.handler &&
                        "run" in prior.handler &&
                        (!("handler" in value) ||
                            !value.handler ||
                            !("run" in value.handler) ||
                            value.handler.run !== prior.handler.run)))
            )
                throw new TypeError("Ambiguous function import " + slot);
            if ("ir" in value) parameters[slot] = value;
            else bindings[slot] = value;
        }
        return names;
    }
    const bound = Object.keys(permissions).length > 0;
    const objects =
        typeof declarations === "function" ? declareObjects(module.ontology, declarations) : declarations;
    const implementations =
        actionTypes &&
        Object.fromEntries(
            Object.entries(actionTypes).map(([name, handler]) => {
                if (handler && typeof handler === "object" && "mode" in handler) {
                    if ("egress" in handler)
                        throw new TypeError("Declare imports on the action that uses them.");
                    if ("run" in handler && ("javascript" in handler || typeof handler.run !== "function"))
                        throw new TypeError("Expected one JavaScript action implementation.");
                    if (handler.afterCommit && handler.mode !== "atomic")
                        throw new TypeError("Only atomic actions can schedule cleanup.");
                    if ("imports" in handler) {
                        const { imports, ...source } = handler;
                        return [name, { ...source, egress: bind(imports as Grants) }];
                    }
                    return [name, handler];
                }
                if (!handler || typeof handler !== "object" || !("compile" in handler))
                    return [name, handler];
                const type = module.ontology.actionTypes.find((a) => a.name === name);
                if (!type) throw new TypeError("Unknown durable action " + name + ".");
                if (typeof handler.compile !== "function")
                    throw new TypeError("Expected an action compiler.");
                return [name, handler.compile(module.ontology, type)];
            })
        );
    const normalized =
        typeof indexes === "function"
            ? Object.entries(indexes(indexScope(module.ontology))).map(([name, path]) => ({ ...path, name }))
            : indexes;
    return immutableDefinition({
        ...rest,
        ...(bound && {
            functions: Object.fromEntries(
                Object.entries(module.functions ?? {}).map(([name, spec]) => [
                    name,
                    typeof spec === "object" && "run" in spec ? spec.run : spec,
                ])
            ),
            egress: permissions,
        }),
        ...(Object.keys(bindings).length && { bindings }),
        ...(Object.keys(parameters).length && { parameters }),
        ...(normalized && { indexes: normalized }),
        ...(objects && { objects }),
        ...(implementations && { actionTypes: implementations }),
    });
}

// Retain identities established by our own deep snapshots. Object.isFrozen alone
// would accept a shallow freeze over mutable children or a changing getter.
const snapshots = new WeakSet<object>();
export function immutableDefinition<M>(module: M): M {
    const snapshot = cloneDefinition(module, snapshots);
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
            snapshots.add(value);
        }
    };
    freeze(snapshot);
    return snapshot;
}
