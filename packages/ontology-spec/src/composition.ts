import { visibleChecks } from "./checks.js";
export { moduleReference } from "./author.js";
import { combineImplementations } from "./combine.js";
import { handlerSlots, type EgressBinding, type EgressAuthority, type EgressRequirement } from "./egress.js";
import {
    Type,
    linkTypeId,
    validate,
    type OntologyIR,
    type TypeDef,
    type FieldDef,
    type Expression,
} from "./ir/index.js";
import {
    immutableDefinition,
    type OntologyImplementation,
    type InlineActionSource,
    type InlineFunctionSource,
    type JavaScriptArtifact,
    type ModuleRelease,
} from "./module.js";
import { aliasSurface, type ContractAliases } from "./utils/aliases.js";
import { publicUserType, projectLifecycle } from "./utils/context.js";
import { referenceTargets, egressTargets } from "./utils/handleTypes.js";
import type { TypedOntology, LinkModel, Value } from "./author.js";
import type { ModuleEnvironment } from "./client.js";
import type { IngressAuthority, IngressReference } from "./ingress.js";
import type { OntologyDefinition, PrimaryKeyOf } from "./model.js";
import type { ProvidedInputs } from "./utils/moduleInputs.js";
import type { OntologyReference, EgressReference } from "./utils/values.js";

type Model<IR> = IR extends TypedOntology<infer O extends OntologyDefinition> ? O : OntologyDefinition;
type Objects<IR> = Model<IR>["objectTypes"];
type Keys<T> = keyof T & string;

/** Omit exports to keep the whole definition. An explicit selection is closed by default.
 * Link names are stable link IDs. Reachable named value types are included automatically. */
export interface ModuleExports<IR extends OntologyIR = OntologyIR> {
    readonly objectTypes?:
        | readonly Keys<Objects<IR>>[]
        | { readonly [K in Keys<Objects<IR>>]?: readonly Keys<Objects<IR>[K]["properties"]>[] };
    readonly actionTypes?: readonly Keys<Model<IR>["actionTypes"]>[];
    readonly functions?: readonly Keys<Model<IR>["functions"]>[];
    readonly linkTypes?: readonly string[];
    readonly types?: readonly (IR extends TypedOntology<OntologyDefinition, infer T> ? Keys<T> : string)[];
}

export type ModuleContract<IR extends OntologyIR = OntologyIR> =
    | IR
    | { readonly ontology: IR; readonly range: string };
export type ContractIR<C extends ModuleContract> = C extends { readonly ontology: infer I extends OntologyIR }
    ? I
    : C;
export type ModuleImports = Readonly<Record<string, ModuleContract>>;

/** Ordinary imports and reference targets are supplied together. A typed
 * property declares a lazy requirement by ID. For dynamic properties,
 * allocations in action programs supply the IDs. */
export interface ModuleComposition<IR extends OntologyIR = OntologyIR> {
    readonly imports?: ModuleImports;
    readonly exports?: ModuleExports<IR>;
    readonly version?: string;
}

/** A host-installed driver, a packaged implementation, or trusted TypeScript
 * for the source bundler. Driver credentials always stay on the host. */
export type AdapterSource = string | { readonly javascript: JavaScriptArtifact; readonly export?: string };
type InlineAdapter = (...args: never[]) => unknown;
type AdapterInput = AdapterSource | InlineAdapter;
export interface AdapterModule<IR extends OntologyIR = OntologyIR> extends ModuleComposition<IR> {
    readonly ontology: IR;
    readonly adapter: AdapterInput;
    /** A dynamic target obtains its public definition from the selected account. */
    readonly dynamic?: true;
    /** Unbound imports travel with a reference instance, never in deployment credentials. */
    readonly parameters?: Readonly<Record<string, EgressRequirement | Value>>;
}
type Adaptable = ModuleComposition & {
    readonly ontology: OntologyIR;
    readonly functions?: never;
    readonly actionTypes?: never;
    readonly indexes?: never;
    readonly migrations?: never;
    readonly storage?: never;
    readonly adapter?: never;
    readonly egress?: never;
    readonly upstream?: never;
    readonly compose?: never;
};
type WithEnvironment<
    Open extends InlineAdapter,
    IR,
    I extends ModuleImports,
    E extends RuntimeInputs,
> = InlineAdapter extends Open
    ? Open
    : (
          request: Pick<
              import("./client.js").EffectFunctionOntologyClient<
                  Model<IR>,
                  import("effect").Effect.Error<ReturnType<Open>>
              >,
              "open" | "egress"
          > &
              import("./client.js").HandlerEnvironment<Model<IR>, ModuleEnvironment<I, IR, E>> & {
                  readonly definition: IR;
              }
      ) => ReturnType<Open>;
type Adapted<M, E extends RuntimeInputs> = Omit<M, "adapter"> & {
    readonly adapter: AdapterInput;
    readonly parameters: Readonly<E>;
    readonly bindings: {};
};

type AdapterEntry<F, E> = F | { readonly run: F; readonly imports: E };

export interface AdapterBuilder<Open extends InlineAdapter = InlineAdapter> {
    /** In a named package the export supplies the dynamic ontology ID. */
    <const E extends RuntimeInputs = {}>(
        implementation: AdapterEntry<
            Exclude<AdapterSource, string> | WithEnvironment<Open, OntologyIR, {}, E>,
            E
        >
    ): Adapted<{ readonly dynamic: true }, E>;
    <const Id extends string, const E extends RuntimeInputs = {}>(
        id: Id,
        implementation: AdapterEntry<AdapterSource | WithEnvironment<Open, OntologyIR, {}, E>, E>
    ): Adapted<{ readonly ontology: OntologyIR & { readonly id: Id }; readonly dynamic: true }, E>;
    <const IR extends OntologyIR, const E extends RuntimeInputs = {}>(
        ontology: IR,
        implementation: AdapterEntry<AdapterSource | WithEnvironment<Open, IR, {}, E>, E>
    ): Adapted<{ readonly ontology: IR }, E>;
    <const M extends Adaptable, const E extends RuntimeInputs = {}>(
        contract: M,
        implementation: AdapterEntry<
            | AdapterSource
            | WithEnvironment<
                  Open,
                  M["ontology"],
                  M extends { readonly imports: infer I extends ModuleImports } ? I : {},
                  E
              >,
            E
        >
    ): Adapted<M, E>;
}

function providerContract(contract: OntologyIR | Adaptable | string) {
    if (typeof contract !== "string") return "ontology" in contract ? contract : { ontology: contract };
    if (!contract.trim() || contract.trim() !== contract)
        throw new TypeError("Expected a dynamic ontology ID.");
    return {
        ontology: {
            id: contract,
            types: [],
            objectTypes: [],
            linkTypes: [],
            actionTypes: [],
            functions: [],
        },
        dynamic: true as const,
    };
}

function adapterModule(
    first: OntologyIR | Adaptable | AdapterEntry<AdapterInput, RuntimeInputs>,
    second?: AdapterEntry<AdapterInput, RuntimeInputs>
) {
    if (arguments.length > 2) throw new TypeError("Declare imports on the handler.");
    const implicit =
        typeof first === "function" ||
        (typeof first === "object" && ("javascript" in first || "run" in first));
    const module = implicit ? { dynamic: true as const } : providerContract(first);
    const entry = implicit ? first : second;
    if (!entry || (implicit && second !== undefined)) throw new TypeError("Declare imports on the handler.");
    const declaration = typeof entry === "object" && "run" in entry ? entry : undefined;
    const implementation = declaration ? declaration.run : entry;
    if (!implementation || (typeof implementation === "string" && (implicit || !implementation.trim())))
        throw new TypeError("An adapter must have a binding name.");
    const parameters = declaration?.imports ?? {};
    for (const [name, input] of Object.entries(parameters)) {
        if (
            !name.trim() ||
            name !== name.trim() ||
            !input ||
            typeof input !== "object" ||
            !("ir" in input) ||
            "limits" in input
        )
            throw new TypeError("Expected a typed adapter import. Supply it with provide().");
    }
    return immutableDefinition({
        ...module,
        adapter: implementation,
        bindings: {},
        parameters,
    });
}
export const makeAdapterBuilder = <Open extends InlineAdapter = InlineAdapter>(): AdapterBuilder<Open> =>
    adapterModule as AdapterBuilder<Open>;
export const adapter = makeAdapterBuilder();

export type RuntimeInputs = Readonly<Record<string, EgressRequirement | Value>>;

/** Each output is one importable ontology. Keep the module's complete
 * contract on the projection so a caller can review the package as a unit. */
type Target = OntologyIR | string;
export type ModuleTargets = Readonly<Record<string, Target>>;
export interface ModuleOutput<I extends RuntimeInputs = RuntimeInputs, O extends Target = Target> {
    readonly signature: ModuleSignature;
    readonly parameters: I;
    readonly target: O;
    readonly output: string;
}
export interface TypedModuleSignature<
    I extends RuntimeInputs = RuntimeInputs,
    E extends ModuleTargets = ModuleTargets,
> {
    readonly signature: ModuleSignature;
    readonly parameters: I;
    readonly exports: { readonly [K in keyof E]: ModuleOutput<I, E[K]> & { readonly output: K } };
}

declare const interfaceOf: unique symbol;
export type ModuleReference<M extends TypedModuleSignature = TypedModuleSignature> = {
    readonly name: string;
    readonly release: string;
    readonly generation: number;
    readonly [interfaceOf]: M;
};

/** A storage name selects a host-provided implementation, never a URL or credentials. */
export type StorageLayout =
    | "isolated"
    | "pooled"
    | "memory"
    | {
          readonly store: string;
          readonly layout: "isolated" | "pooled";
      };
function layout<const L extends "isolated" | "pooled">(layout: L) {
    function select(): L;
    function select<const T extends string>(store: T): { readonly store: T; readonly layout: L };
    function select(store?: string) {
        if (store === undefined) return layout;
        if (!store.trim()) throw new TypeError("Expected a storage name.");
        return Object.freeze({ store, layout });
    }
    return select;
}
/** Separate physical storage per instance. */
export const isolated = layout("isolated");
/** Co-locate sibling instances under an enclosing authority. Row identities remain isolated. */
export const pooled = layout("pooled");
/** Ephemeral state lasts only for the active instance. */
export const memory = () => "memory" as const;
/** Set maxCommits to zero at creation for watches without replay.
 * Online migration catch-up and resumable change feeds require history. */
export interface OwnedHistory {
    readonly maxCommits?: number;
    readonly maxAgeMs?: number;
}
type OwnedOptions<S extends StorageLayout> = { readonly storage?: S; readonly history?: OwnedHistory };
/** Co-locate compatible implementations in one transaction domain. A plain
 * composition keeps its providers independent, including their permissions. */
export function owned<const IR extends OntologyIR, const S extends StorageLayout = "isolated">(
    module: ComposedModule & {
        readonly ontology: IR;
        readonly bindings: Readonly<Record<string, ModuleBinding>>;
    },
    options?: OwnedOptions<S>
): OntologyImplementation<IR> & { readonly storage: S; readonly history?: OwnedHistory };
export function owned<
    const M extends ModuleNode & {
        readonly adapter?: never;
        readonly upstream?: never;
        readonly compose?: never;
        readonly storage?: never;
    },
    const S extends StorageLayout = "isolated",
>(
    module: M,
    options?: OwnedOptions<S>
): Omit<M, "storage"> & { readonly storage: S; readonly history?: OwnedHistory };
export function owned(module: ModuleNode, options?: OwnedOptions<StorageLayout>): unknown {
    if (options?.storage === "memory" && options.history)
        throw new TypeError("Memory instances do not retain change history.");
    return immutableDefinition({
        ...("compose" in module ? combineImplementations(module) : module),
        storage: options?.storage ?? "isolated",
        ...(options?.history && { history: options.history }),
    });
}

export interface PackagedModule<IR extends OntologyIR = OntologyIR> extends Pick<
    ModuleComposition<IR>,
    "exports"
> {
    readonly release: ModuleRelease<IR>;
}
export interface UpstreamModule extends ModuleComposition {
    readonly ontology: OntologyIR;
    readonly upstream: "proxy" | "cachedProxy" | "replica" | "parentObject" | "export";
    readonly imports: { readonly upstream: ModuleContract };
}
export interface ComposedModule extends ModuleComposition {
    readonly ontology: OntologyIR;
    readonly compose: true;
    readonly aliases?: Readonly<Record<string, ContractAliases>>;
}

type Local<K, A> = K extends keyof A ? A[K] & string : K;
type Rename<M, A> = { [K in keyof M as Local<K, A> & string]: M[K] };
type End<E extends { objectType: string }, A> = Omit<E, "objectType"> & {
    objectType: Local<E["objectType"], A>;
};
type RenameLink<L, A> = L extends OntologyIR["linkTypes"][number]
    ? Omit<L, "source" | "target"> & { source: End<L["source"], A>; target: End<L["target"], A> }
    : never;
type AliasView<
    IR extends OntologyIR,
    A extends ContractAliases,
    L extends readonly OntologyIR["linkTypes"][number][] = readonly RenameLink<
        IR["linkTypes"][number],
        A["objectTypes"]
    >[],
> =
    IR extends TypedOntology<infer O extends OntologyDefinition, infer T, infer Id>
        ? TypedOntology<
              {
                  context: O["context"];
                  objectTypes: Rename<O["objectTypes"], A["objectTypes"]>;
                  actionTypes: Rename<O["actionTypes"], A["actionTypes"]>;
                  functions: Rename<O["functions"], A["functions"]>;
                  linkTypes: LinkModel<L, keyof Rename<O["objectTypes"], A["objectTypes"]>>;
              },
              T,
              Id,
              L
          >
        : OntologyIR;

type AliasInput<C extends ModuleContract> = {
    readonly [K in keyof ContractAliases]?: Partial<Record<Keys<Model<ContractIR<C>>[K]>, string>>;
};
/** Import an existing provider under local names. Only the composed surface
 * sees these names. Linking and version checks still use the original contract. */
export function alias<
    const C extends ModuleContract,
    const A extends ContractAliases & AliasInput<NoInfer<C>>,
>(
    contract: C,
    names: A & {
        [K in keyof A]: K extends keyof AliasInput<C>
            ? Record<Exclude<keyof A[K], keyof NonNullable<AliasInput<C>[K]>>, never>
            : never;
    }
) {
    return immutableDefinition({ contract, aliases: names });
}
/** One assembly can return several independent entry points. Only the resource
 * chosen at deployment and its reachable dependencies enter a release. */
declare const expectedOntology: unique symbol;
/** An interaction with the installer's policy editor. Resolves to the
 * canonical expression IR at assembly, outside the property vocabulary. */
type ExpressionInput = { readonly type: "Expression"; readonly optional?: boolean };
/** Build-time resource slots bind a provider. Ordinary fields contain their
 * decoded values. A stored handle is never itself an installation grant. */
type NetworkInputs = {
    egressAuthorityReference: EgressAuthority;
    ingressAuthorityReference: IngressAuthority;
    ingressReference: IngressReference;
};
type NetworkResource = { readonly resource: keyof NetworkInputs };
export type ModuleRequirements = Readonly<
    Record<
        string,
        ModuleContract | EgressRequirement | Value | ModuleOutput | ExpressionInput | NetworkResource
    >
>;
type Resource<T> = T extends ModuleContract
    ? ContractIR<T>
    : T extends { target: infer U extends OntologyIR }
      ? U
      : never;
type Argument<T> = T extends NetworkResource
    ? NetworkInputs[T["resource"]]
    : T extends ExpressionInput
      ? T extends { optional: true }
          ? Expression | undefined
          : Expression
      : T extends ModuleOutput
        ? ModuleProvider
        : T extends { ir: { kind: "egressReference" } }
          ? EgressInput
          : T extends ModuleContract | { ir: { kind: "ontologyReference" } }
            ? ModuleProvider
            : T extends Value
              ? T["Type"]
              : never;
export type ModuleArguments<I extends ModuleRequirements> = ProvidedInputs<{
    [K in keyof I]: Argument<I[K]>;
}>;
// A parameterized import either remains open or has a concrete
// implementation with the exact instance arguments checked at assembly.
type CheckedInput<T> =
    T extends ModuleOutput<infer Args, infer O>
        ? | T
          | (keyof Args extends never
                ? Exclude<ModuleProvider, ModuleOutput>
                : ModuleNode & {
                      readonly ontology: O extends string ? OntologyIR & { readonly id: O } : O;
                      readonly parameters: Args;
                  })
        : [Resource<T>] extends [never]
          ? Argument<T>
          : ModuleProvider & { readonly [expectedOntology]: Resource<T> };
export type ModuleInputs<I extends ModuleRequirements> = {
    readonly [K in keyof I]: CheckedInput<I[K]>;
};
export type ModuleType = TypeDef | { readonly kind: keyof NetworkInputs };
export interface ModuleField extends Omit<FieldDef, "type"> {
    readonly type: ModuleType;
    /** A string target requires only the logical ID. A full declaration pins the schema as well. */
    readonly contract?: string;
    readonly range?: string;
    /** Interface of a provider chosen by the supplying module. */
    readonly module?: ModuleSignature;
    /** Named export of the required module, independent of the local binding name. */
    readonly output?: string;
}
/** Data for a registry or installation UI. It contains no build code, bound
 * services or credentials. Exports are open only for build-time helpers. */
export interface ModuleSignature {
    readonly imports: readonly ModuleField[];
    readonly exports?: readonly ModuleField[];
    readonly types: readonly import("./ir/index.js").NamedTypeDef[];
    readonly objectKeys: Readonly<Record<string, TypeDef>>;
}
/** An installer can inspect the portable interface without evaluating the
 * source. Supply its imports with provide() to assemble one instance. */
export interface Module<I extends ModuleRequirements, Out> {
    readonly imports: I;
    readonly signature: ModuleSignature;
    readonly build: (inputs: ModuleArguments<I>) => Out;
    /** Type-only. A library can specialize its exports for the supplied inputs. */
    readonly supplied?: unknown;
}
type SourceModule = {
    readonly signature: ModuleSignature;
    readonly imports: ModuleRequirements;
    readonly build: (...args: never[]) => unknown;
};

export function providerOntology(provider: ModuleProvider): OntologyIR {
    if ("signature" in provider) {
        if (typeof provider.target === "string")
            throw new TypeError("An ID-only export has no static schema.");
        return exportedOntology(provider.target);
    }
    if ("manifest" in provider) return exportedOntology(provider.manifest.ontology);
    const ir = "release" in provider ? provider.release.manifest.ontology : provider.ontology;
    return exportedOntology(ir, "exports" in provider ? provider.exports : undefined);
}

type PublicIR<V, I extends OntologyIR> = V extends { readonly exports: infer A extends ModuleExports<I> }
    ? Projected<I, A>
    : I;
type ProviderIR<V> = V extends { readonly [expectedOntology]: infer I extends OntologyIR }
    ? I
    : V extends { readonly manifest: { readonly ontology: infer I extends OntologyIR } }
      ? I
      : V extends { readonly release: ModuleRelease<infer I> }
        ? PublicIR<V, I>
        : V extends { readonly ontology: infer I extends OntologyIR }
          ? PublicIR<V, I>
          : OntologyIR;
type Import =
    | ModuleProvider
    | ModuleContract
    | { readonly contract: ModuleContract; readonly aliases: ContractAliases };
type Imports = Readonly<Record<string, Import>>;
type Original<I extends Imports> = {
    [K in keyof I]: I[K] extends { contract: infer C extends ModuleContract }
        ? C
        : I[K] extends ModuleContract
          ? I[K]
          : ProviderIR<I[K]>;
};
type Surface<C extends Import> = C extends {
    contract: infer R extends ModuleContract;
    aliases: infer A extends ContractAliases;
}
    ? AliasView<ContractIR<R>, A>
    : C extends ModuleContract
      ? ContractIR<C>
      : ProviderIR<C>;
type Merge<T> = (T extends unknown ? (part: T) => void : never) extends (part: infer M) => void
    ? { [K in keyof M]: M[K] }
    : never;
type Members<I extends Imports> = Surface<I[keyof I]>;
type Combined<Id extends string, I extends Imports> =
    Members<I> extends TypedOntology<infer O extends OntologyDefinition, infer T>
        ? TypedOntology<
              {
                  context: Merge<NonNullable<O["context"]>>;
                  objectTypes: Merge<O["objectTypes"]>;
                  actionTypes: Merge<O["actionTypes"]>;
                  functions: Merge<O["functions"]>;
                  linkTypes: Merge<O["linkTypes"]>;
              },
              Merge<T>,
              Id,
              readonly Members<I>["linkTypes"][number][]
          >
        : OntologyIR;
type Composition<IR, I extends Imports> = {
    readonly ontology: IR;
    readonly imports: Original<I>;
    readonly compose: true;
} & (Extract<I[keyof I], ModuleProvider> extends never
    ? {}
    : {
          readonly bindings: {
              [
                  K in keyof I as I[K] extends ModuleContract
                      ? never
                      : I[K] extends ModuleProvider
                        ? K
                        : never
              ]: I[K];
          };
      });

/** With just an ID, expose the disjoint union of the imports' public contracts.
 * Use an explicit ontology for cross-source links, a public subset or a policy. */
export function compose<const Id extends string, const I extends Imports>(options: {
    readonly id: Id;
    readonly imports: I;
    readonly ontology?: never;
}): Composition<Combined<Id, I>, I>;
export function compose<const IR extends OntologyIR, const I extends Imports>(options: {
    readonly ontology: IR;
    readonly imports: I;
    readonly id?: never;
}): Composition<IR, I>;
export function compose(options: {
    readonly ontology?: OntologyIR;
    readonly id?: string;
    readonly imports: Imports;
}) {
    const values = Object.entries(options.imports);
    const bindings: Record<string, ModuleProvider> = Object.create(null);
    const imports: ModuleImports = Object.fromEntries(
        values.map(([slot, v]) => {
            if ("contract" in v) return [slot, v.contract];
            if ("objectTypes" in v || "range" in v) return [slot, v];
            bindings[slot] = v;
            return [slot, providerOntology(v)];
        })
    );
    const aliases = Object.fromEntries(
        values.flatMap(([slot, v]) => ("contract" in v ? [[slot, v.aliases] as const] : []))
    );
    if (options.ontology && options.id !== undefined)
        throw new TypeError("Choose a composed ontology or an ID.");
    const ontology = options.ontology ?? combinedOntology(options.id, imports, aliases);
    const composed = immutableDefinition({
        ontology,
        imports,
        compose: true as const,
        ...(Object.keys(aliases).length && { aliases }),
    });
    if (!Object.keys(bindings).length) return composed;
    return provide(composed, () => bindings);
}

function combinedOntology(
    id: string | undefined,
    imports: ModuleImports,
    aliases: Readonly<Record<string, ContractAliases>>
) {
    const slots = Object.keys(imports).sort();
    if (!id?.trim() || !slots.length)
        throw new TypeError("A composition needs an ID and at least one import.");
    const sources = slots.map((slot) => {
        const contract = imports[slot]!;
        const ir = "ontology" in contract ? contract.ontology : contract;
        if (ir.policy?.actions?.some((rule) => rule.bind?.length))
            throw new TypeError("Specify the composed ontology for action bindings on " + slot);
        const api = exportedOntology(ir);
        return Object.hasOwn(aliases, slot) ? aliasSurface(api, aliases[slot]!) : api;
    });
    function unique<T>(items: T[], key: (item: T) => string) {
        const names = new Set<string>();
        for (const item of items) {
            const name = key(item);
            if (names.has(name)) throw new TypeError("Ambiguous composed member " + name);
            names.add(name);
        }
        return items;
    }
    const byName = (item: { name: string }) => item.name;
    // Imports without session claims receive just their declared identity.
    // Multiple claim schemas still need an explicit projection if they differ.
    const contexts = sources.flatMap(({ context }) => (context ? [context] : []));
    const context = contexts[0];
    if (contexts.some((other) => JSON.stringify(other) !== JSON.stringify(context)))
        throw new TypeError("Specify the composed ontology for different session contexts.");
    const users = sources.flatMap(({ user }) => (user ? [user] : []));
    const user =
        users.find(
            (type) =>
                type.kind === "objectReference" ||
                (type.kind === "optional" && type.value.type.kind === "objectReference")
        ) ?? users[0];
    const key = sources.find((source) => source.user === user);
    const keyType = key && publicUserType(key, []);
    if (
        users.some(
            (type) =>
                JSON.stringify(type) !== JSON.stringify(user) &&
                JSON.stringify(type) !== JSON.stringify(keyType)
        )
    )
        throw new TypeError("Choose an explicit user type for a composition with different identities.");
    return exportedOntology({
        id,
        ...(user && { user }),
        ...(context && { context }),
        types: unique(
            sources.flatMap((ir) => ir.types),
            byName
        ),
        objectTypes: unique(
            sources.flatMap((ir) => ir.objectTypes),
            byName
        ),
        actionTypes: unique(
            sources.flatMap((ir) => ir.actionTypes),
            byName
        ),
        functions: unique(
            sources.flatMap((ir) => ir.functions),
            byName
        ),
        linkTypes: unique(
            sources.flatMap((ir) => ir.linkTypes),
            linkTypeId
        ),
    });
}

/** A lexical name in one assembly. Only the compiler sees the symbol. A release
 * stores the absolute node path and the scope in which to resolve that path. */
export interface ModuleSelf<IR extends OntologyIR = OntologyIR> {
    readonly lexical: symbol;
    readonly parentObject?: true;
    readonly ontology: IR;
    readonly slot?: string;
    readonly local?: string;
}

/** Limit an import to the object through which this instance was opened.
 * The receiving import determines the object type and visible properties. */
export function parentObject<IR extends OntologyIR>(parent: ModuleSelf<IR>) {
    return Object.freeze({ ...parent, parentObject: true as const });
}
export type ModuleNode = (
    | (Omit<OntologyImplementation, "functions" | "actionTypes"> & {
          readonly storage?: StorageLayout;
          readonly history?: OwnedHistory;
          /** Per-instance handler grants are supplied by the creating action. */
          readonly parameters?: RuntimeInputs;
          /** Inline code survives assembly. The source bundler must replace it before publishing. */
          readonly actionTypes?: Readonly<
              Record<
                  string,
                  | NonNullable<OntologyImplementation["actionTypes"]>[string]
                  | InlineActionSource
                  | ((...args: never[]) => unknown)
              >
          >;
          readonly functions?: Readonly<
              Record<
                  string,
                  | NonNullable<OntologyImplementation["functions"]>[string]
                  | InlineFunctionSource
                  | ((...args: never[]) => unknown)
              >
          >;
      })
    | AdapterModule
    | (PackagedModule & { readonly storage?: StorageLayout; readonly history?: OwnedHistory })
    | UpstreamModule
    | ComposedModule
) &
    ModuleComposition & {
        /** Explicitly export request mappings for this authority. Deploying
         * a graph cannot make them public. A server selects and mounts them. */
        readonly router?: import("./router.js").HttpRouter;
        readonly bindings?: Readonly<Record<string, ModuleBinding>>;
        readonly scopes?: readonly symbol[];
        /** Captured dependencies of views. These are never in a handler's imports. */
        readonly locals?: Readonly<Record<string, ModuleNode | ModuleRelease>>;
    };
/** A release records the public locator. The host resolves the value
 * through the provider's authorized view each time a handler needs it. */
export interface PropertyDependency<T = unknown> {
    readonly provider: Exclude<ModuleProvider, ModuleOutput>;
    readonly source: {
        readonly objectType: string;
        readonly primaryKey: string | number;
        readonly path: readonly [string, ...string[]];
        /** Ordinary imported value. An egress path binds a revocable grant instead. */
        readonly type?: TypeDef;
    };
    readonly [propertyType]?: T;
}
declare const propertyType: unique symbol;
const selector = Symbol.for("@party-stack/ontology-spec/module/property");
type Selection<T> = { readonly [selector]: PropertyDependency<T> };
type Property<T> = Selection<NonNullable<T>> &
    (NonNullable<T> extends readonly unknown[] | EgressReference | OntologyReference
        ? unknown
        : NonNullable<T> extends object
          ? { readonly [K in keyof NonNullable<T> & string]-?: Property<NonNullable<T>[K]> }
          : unknown);
type ObjectFields<
    O extends OntologyDefinition,
    N extends keyof O["objectTypes"],
> = string extends keyof O["objectTypes"]
    ? Record<string, Selection<never>>
    : {
          readonly [
              K in keyof O["objectTypes"][N]["properties"] & string
          ]-?: K extends O["objectTypes"][N]["primaryKey"]
              ? O["objectTypes"][N]["properties"][K]
              : Property<O["objectTypes"][N]["properties"][K]>;
      };
type ModelFor<M> = Model<ProviderIR<M>>;

/** Module construction can add desired objects only to a concrete, local
 * implementation. Choosing an adapter or a read view never takes ownership. */
export type ObjectOwner = ModuleNode & {
    readonly ontology: OntologyIR;
    readonly adapter?: never;
    readonly compose?: never;
    readonly upstream?: never;
    readonly release?: never;
};
export interface ObjectAssembly {
    readonly object: <const M extends ObjectOwner, const N extends Keys<Model<M["ontology"]>["objectTypes"]>>(
        owner: M,
        objectType: N,
        values: import("./subscriptions.js").ManagedProperties<M["ontology"], NoInfer<N>>
    ) => ObjectFields<Model<M["ontology"]>, N>;
}

const selectable = new WeakMap<object, Map<string, OntologyIR["objectTypes"][number]>>();
function selectableObjects(provider: PropertyDependency["provider"]) {
    const cached = selectable.get(provider);
    if (cached) return cached;
    const objects = new Map(providerOntology(provider).objectTypes.map((type) => [type.name, type]));
    if (Object.isFrozen(provider)) selectable.set(provider, objects);
    return objects;
}

/** Select properties without taking ownership. The primary key is already
 * known. Other field reads, including nested ones, build paths just like
 * the typed query builder. No client, data or access token enters the graph. */
export function getObject<
    const M extends PropertyDependency["provider"],
    const N extends Keys<ModelFor<M>["objectTypes"]>,
>(
    provider: M,
    objectType: N,
    primaryKey: PrimaryKeyOf<ModelFor<M>, NoInfer<N>> & (string | number)
): ObjectFields<ModelFor<M>, N> {
    const object = selectableObjects(provider).get(objectType);
    if (!object) throw new TypeError("Unknown public object type " + objectType + ".");
    const select = (path: readonly [string, ...string[]]): object => {
        const value = { provider, source: { objectType, primaryKey, path } };
        return new Proxy(
            { [selector]: value },
            {
                get: (target, key) =>
                    typeof key === "string" ? select([...path, key]) : Reflect.get(target, key),
                ownKeys: () => {
                    throw new TypeError(
                        "Supply a selected property with provide(). Only the primary key is available at build time."
                    );
                },
            }
        );
    };
    return Object.fromEntries(
        object.properties.map(({ name }) => [name, name === object.primaryKey ? primaryKey : select([name])])
    ) as ObjectFields<ModelFor<M>, N>;
}

export type EgressInput = EgressBinding | PropertyDependency<EgressReference> | Selection<EgressReference>;
// Tag data before traversing the provider graph. A user's record can
// contain arbitrary field names, including "provider", "origin" or "source".
type Constant = { readonly constant: unknown; readonly field: Value };
export type ModuleBinding = ModuleProvider | EgressBinding | PropertyDependency | Constant;
function isSelection(input: unknown): input is Selection<unknown> {
    return !!input && typeof input === "object" && selector in input;
}
export type ModuleProvider = ModuleNode | ModuleRelease | ModuleSelf | ModuleOutput;

/** Only a named export can supply the ID of an otherwise anonymous adapter. */
type AdapterExport = Pick<AdapterModule, "adapter" | "parameters"> & {
    readonly dynamic: true;
    readonly bindings: Readonly<Record<string, ModuleBinding>>;
};
export interface NamedPackage {
    readonly exports: Readonly<Record<string, ModuleNode | ModuleRelease | AdapterExport>>;
}
export function packageExport(
    name: string,
    output: NamedPackage["exports"][string]
): ModuleNode | ModuleRelease {
    if ("ontology" in output || "release" in output || "manifest" in output) return output;
    if (!("adapter" in output) || output.dynamic !== true)
        throw new TypeError("Expected an implementation for export " + name + ".");
    return { ...output, ...providerContract(name) };
}

type ReferenceKind = "ontology" | "dynamic" | "egress";
type ReferenceIds<T, Kind extends ReferenceKind, Depth extends 1[] = []> =
    T extends OntologyReference<infer Id>
        ? string extends Id
            ? Kind extends "dynamic"
                ? true
                : never
            : Kind extends "ontology"
              ? Id
              : never
        : T extends EgressReference<infer Egress>
          ? Kind extends "egress"
              ? Egress
              : never
          : Depth["length"] extends 6
            ? never
            : T extends ReadonlyArray<infer V>
              ? ReferenceIds<V, Kind, [1, ...Depth]>
              : T extends object
                ? { [P in keyof T]-?: ReferenceIds<T[P], Kind, [1, ...Depth]> }[keyof T]
                : never;
/** Ontology IDs declared by reference-valued properties, including nested records. */
type Targets<I, Kind extends ReferenceKind> =
    I extends TypedOntology<infer O extends OntologyDefinition>
        ? {
              [K in keyof O["objectTypes"]]: ReferenceIds<O["objectTypes"][K]["properties"], Kind>;
          }[keyof O["objectTypes"]]
        : string;
export type OntologyReferenceTargets<I> = Targets<I, "ontology">;
export type EgressReferenceTargets<I> = Targets<I, "egress">;
type Uses<T> = T extends { readonly imports: infer Slots } ? Keys<Slots> : never;
type HandlerSlotsOf<M, K extends "actionTypes" | "functions"> =
    M extends Record<K, infer T> ? Uses<T[keyof T]> : never;
type FixedSlots<M> = HandlerSlotsOf<M, "actionTypes"> | HandlerSlotsOf<M, "functions">;
// Concrete allocation targets for dynamic references exist only in the
// action IR. Check those names in provide().
type PropertySlots<O> =
    true extends Targets<O, "dynamic"> ? string : OntologyReferenceTargets<O> | EgressReferenceTargets<O>;
type Slots<M> =
    | ParametersOf<M>
    | FixedSlots<M>
    | (M extends { readonly imports: infer I } ? Keys<I> : never)
    | (M extends UpstreamModule | ComposedModule
          ? never
          : M extends { readonly release: ModuleRelease }
            ? string
            : M extends { readonly ontology: infer O }
              ? PropertySlots<O>
              : never);
type Bound<M> = M extends { readonly bindings: infer P } ? Keys<P> : never;
type ParametersOf<M> = M extends { readonly parameters: infer P } ? Keys<P> : never;
/** The same slot map drives partial provision, resolution and the loader.
 * An inferred slot can also carry an explicit version/contract. */
export function moduleSlots(node: ModuleNode) {
    const ir = "release" in node ? node.release.manifest.ontology : node.ontology;
    // Exports narrow what callers can see, never the implementation's dependencies.
    const targets = "upstream" in node || "compose" in node ? new Set<string>() : referenceTargets(ir);
    const imports = "release" in node ? node.release.manifest.imports : node.imports;
    const properties = "upstream" in node || "compose" in node ? new Set<string>() : egressTargets(ir);
    const egress = new Set(properties);
    // An adapter has a single entry point. Its supplied imports are its
    // entire fixed environment. Only the unbound inputs vary per instance.
    const required = handlerSlots(
        "release" in node
            ? node.release.manifest.implementation
            : "functions" in node || "actionTypes" in node
              ? node
              : {}
    );
    const values = new Map<string, TypeDef>();
    const requireEgress = (key: string) => {
        if (required.has(key) && required.get(key)?.kind !== "egressReference")
            throw new TypeError("Expected egress input " + key);
        required.set(key, Type.egressReference({ egress: key }));
    };
    for (const [key, binding] of Object.entries(node.bindings ?? {})) {
        if ("adapter" in node && !properties.has(key)) {
            if ("constant" in binding) required.set(key, binding.field.ir);
            else if ("provider" in binding && binding.source.type) required.set(key, binding.source.type);
            else if ("origin" in binding || "provider" in binding) requireEgress(key);
        }
        if ("origin" in binding) for (const slot of binding.handler?.imports ?? []) requireEgress(slot);
    }
    if ("parameters" in node) {
        for (const key of Object.keys(node.parameters ?? {})) {
            if (properties.has(key))
                throw new TypeError("An egress property already declares binding " + key + ".");
            if (targets.has(key) || Object.hasOwn(imports ?? {}, key))
                throw new TypeError("Conflicting instance input " + key + ".");
        }
    }
    for (const [slot, type] of required) {
        if (properties.has(slot))
            throw new TypeError("An egress property already declares binding " + slot + ".");
        if ("parameters" in node && Object.hasOwn(node.parameters ?? {}, slot)) continue;
        if (type.kind === "egressReference") egress.add(slot);
        else {
            if (targets.has(slot) || Object.hasOwn(imports ?? {}, slot))
                throw new TypeError("Ambiguous value and ontology binding " + slot + ".");
            values.set(slot, type);
        }
    }
    for (const slot of egress)
        if (targets.has(slot) || Object.hasOwn(imports ?? {}, slot))
            throw new TypeError("Ambiguous egress and ontology binding " + slot + ".");
    return {
        targets,
        egress,
        properties,
        values,
        slots: new Set([...Object.keys(imports ?? {}), ...targets, ...egress, ...values.keys()]),
    };
}

// A pulled IR can have dynamic slots. Check concrete authoring sites here
// and recheck decoded releases in moduleSlots and the graph verifier.
type PropertyBinding<M, K> = M extends { readonly ontology: infer O }
    ? string extends EgressReferenceTargets<O>
        ? ModuleBinding
        : K extends EgressReferenceTargets<O>
          ? EgressAuthority
          : ModuleProvider
    : ModuleBinding;
type ParameterBinding<P> = P extends EgressRequirement
    ? EgressInput
    : P extends Value
      ? Selection<P["Type"]> | P["Type"]
      : never;
// Pulled packages retain only the runtime signature. The graph verifier
// enforces their declared slot types before any provider can run.
type BindingFor<M, K> = M extends PackagedModule
    ? unknown
    : K extends ParametersOf<M>
      ? M extends { readonly parameters: infer P }
          ? ParameterBinding<P[K & keyof P]>
          : never
      : K extends FixedSlots<M>
        ? EgressInput | PropertyDependency | Selection<unknown>
        : M extends { readonly imports: infer I }
          ? K extends keyof I
              ? ModuleProvider
              : PropertyBinding<M, K>
          : PropertyBinding<M, K>;

type Unpack<M, K, X> =
    X extends Selection<infer T>
        ? PropertyDependency<T>
        : M extends { readonly parameters: infer P }
          ? K extends keyof P
              ? P[K] extends EgressRequirement
                  ? X
                  : Constant
              : X
          : X extends ModuleBinding
            ? X
            : Constant;
type Provided<M, B> = Omit<M, "bindings" | "parameters"> &
    (M extends { readonly parameters: infer P }
        ? Exclude<keyof P, keyof B> extends never
            ? {}
            : { readonly parameters: Omit<P, keyof B> }
        : {}) & {
        readonly bindings: (M extends { readonly bindings: infer P } ? P : {}) & {
            [K in keyof B]: Unpack<M, K, B[K]>;
        };
    };

type SelectionFor<M> = M extends { readonly ontology: infer IR extends OntologyIR }
    ? IR
    : M extends { readonly release: ModuleRelease<infer IR> }
      ? IR
      : OntologyIR;
type CheckedBindings<M, B> = B & {
    [K in keyof B]: K extends Bound<M> ? never : K extends Slots<M> ? BindingFor<M, K> : never;
};

/** Capture an ordinary variable reused inside a nested assembly. The canonical
 * binding must be a fixed slot of this scope. Never hoist reference instances
 * or merge independently constructed modules with identical releases. */
function capture(module: ModuleNode, self: ModuleSelf, supplied: Readonly<Record<string, ModuleBinding>>) {
    const names = new Map<ModuleBinding, string>();
    const fixed = (value: ModuleBinding): value is ModuleNode | ModuleRelease =>
        !(
            "origin" in value ||
            "provider" in value ||
            "lexical" in value ||
            "signature" in value ||
            "constant" in value
        );
    const { targets } = moduleSlots(module);
    for (const name of Object.keys(supplied).sort()) {
        const value = supplied[name]!;
        if (fixed(value) && !targets.has(name) && !names.has(value)) names.set(value, name);
    }
    // A property dependency uses the same instance as a sibling import.
    for (const name of Object.keys(supplied).sort()) {
        const value = supplied[name]!;
        if ("provider" in value && fixed(value.provider) && !names.has(value.provider))
            names.set(value.provider, name);
    }
    // Two projected exports can share an underlying instance even when the
    // underlying authority is private. A plain binding map and two different
    // implementations of the same release still construct independent instances.
    const views = new Map<ModuleNode | ModuleRelease, string[]>();
    for (const [view, slot] of names) {
        if (
            !("upstream" in view) ||
            !(view.upstream === "export" || (view.upstream === "proxy" && view.exports))
        )
            continue;
        const source = view.bindings?.upstream;
        if (!source || !fixed(source) || names.has(source)) continue;
        views.set(source, [...(views.get(source) ?? []), slot]);
    }
    const locals: Record<string, ModuleNode | ModuleRelease> = Object.create(null);
    const localNames = new Map<ModuleNode | ModuleRelease, string>();
    for (const [source, viewsOfSource] of views) {
        if (viewsOfSource.length < 2) continue;
        const name = providerOntology(source).id ?? viewsOfSource[0]!;
        if (Object.hasOwn(locals, name) || Object.hasOwn(module.locals ?? {}, name))
            throw new TypeError("Ambiguous private dependency " + name + ". Bind each instance explicitly.");
        locals[name] = source;
        localNames.set(source, name);
    }
    const visit = (value: ModuleBinding, owner: ModuleNode, name: string): ModuleBinding => {
        if ("provider" in value) {
            const provider = visit(value.provider, owner, name);
            if (
                "provider" in provider ||
                "origin" in provider ||
                "signature" in provider ||
                "constant" in provider
            )
                throw new TypeError("Expected an ontology property provider.");
            return provider === value.provider ? value : { ...value, provider };
        }
        if (!fixed(value)) return value;
        const slot = names.get(value);
        const local = localNames.get(value);
        if (local && !moduleSlots(owner).targets.has(name))
            return { lexical: self.lexical, local, ontology: providerOntology(value) };
        if (
            slot !== undefined &&
            !(module === owner && slot === name) &&
            !moduleSlots(owner).targets.has(name)
        ) {
            const ontology =
                "manifest" in value
                    ? value.manifest.ontology
                    : "release" in value
                      ? value.release.manifest.ontology
                      : value.ontology;
            return { lexical: self.lexical, slot, ontology };
        }
        if ("manifest" in value || !value.bindings) return value;
        const bindings = Object.entries(value.bindings).map(
            ([key, item]) => [key, visit(item, value, key)] as const
        );
        return bindings.every(([key, item]) => item === value.bindings![key])
            ? value
            : { ...value, bindings: Object.fromEntries(bindings) };
    };
    const bindings = Object.fromEntries(
        Object.entries(supplied).map(([key, value]) => [key, visit(value, module, key)])
    );
    for (const [slot, source] of Object.entries(locals)) {
        localNames.delete(source);
        const result = visit(source, module, slot);
        if (!fixed(result)) throw new TypeError("Expected a fixed dependency.");
        locals[slot] = result;
        localNames.set(source, slot);
    }
    return { bindings, locals };
}

/** Provide all imports of a source module to assemble its exports once. */
export function provide<const M extends SourceModule, const B extends Parameters<M["build"]>[0]>(
    module: M,
    bindings: B & Record<Exclude<keyof B, keyof M["imports"]>, never>
): ReturnType<(M & { readonly supplied: B })["build"]>;
export function provide<const M extends SourceModule>(
    module: keyof M["imports"] extends never ? M : never
): ReturnType<M["build"]>;
/** Fill any subset of the named imports. A callback also introduces a lexical
 * scope. A plain map continues to instantiate each occurrence independently.
 * Ordinary values become public configuration in the deployment graph.
 * Use getObject() for a policy-checked read at invocation time. */
export function provide<const M extends ModuleNode, const B extends Readonly<Record<string, unknown>>>(
    module: M,
    bindings: CheckedBindings<M, B>
): Provided<M, B>;
export function provide<const M extends ModuleNode, const B extends Readonly<Record<string, unknown>>>(
    module: M,
    assemble: (scope: { readonly self: ModuleSelf<SelectionFor<M>> }) => CheckedBindings<M, B>
): Provided<M, B>;
export function provide(
    module: ModuleNode | Module<{}, unknown>,
    input?:
        | Readonly<Record<string, unknown>>
        | ((scope: { readonly self: ModuleSelf }) => Readonly<Record<string, unknown>>)
): unknown {
    if ("build" in module)
        return module.build(
            Object.fromEntries(
                Object.entries(input ?? {}).map(([name, value]) => [
                    name,
                    isSelection(value) ? value[selector] : value,
                ])
            )
        );
    if (!input) throw new TypeError("Expected module bindings.");
    const scope = Symbol();
    const ir = "release" in module ? module.release.manifest.ontology : module.ontology;
    const self = Object.freeze({
        lexical: scope,
        ontology: module.exports ? exportedOntology(ir, module.exports) : ir,
    });
    const supplied = typeof input === "function" ? input({ self }) : input;
    const checked: Record<string, ModuleBinding> = Object.create(null);
    // Check the original requirements before consuming any of them.
    const current = "parameters" in module ? module.parameters : undefined;
    const { slots, egress, properties, values } = moduleSlots(module);
    for (const [name, field] of Object.entries(current ?? {})) {
        slots.add(name);
        if (field.ir.kind === "egressReference") egress.add(name);
        else values.set(name, field.ir);
    }
    for (const [slot, input] of Object.entries(supplied)) {
        if (!slots.has(slot)) throw new TypeError("Unknown import " + slot);
        if (Object.hasOwn(module.bindings ?? {}, slot)) throw new TypeError("Already provided " + slot);
        const type = values.get(slot);
        if (type) {
            if (isSelection(input)) {
                const selected = input[selector];
                checked[slot] = { ...selected, source: { ...selected.source, type } };
            } else {
                // A packaged handler retains its IR but no builder metadata.
                const field = current?.[slot] ?? { ir: type, dependencies: [] };
                checked[slot] = { constant: input, field: field as Value };
            }
            continue;
        }
        const binding = (isSelection(input) ? input[selector] : input) as ModuleBinding;
        if (!binding || typeof binding !== "object" || "constant" in binding)
            throw new TypeError("Wrong binding kind for " + slot + ".");
        if ("provider" in binding && properties.has(slot))
            throw new TypeError("A selected grant cannot issue new grants.");
        if (egress.has(slot) !== ("origin" in binding || "provider" in binding))
            throw new TypeError("Wrong binding kind for " + slot + ".");
        if (properties.has(slot) !== ("delegation" in binding && binding.delegation === true))
            throw new TypeError("An issuing property requires egressAuthority at " + slot + ".");
        checked[slot] = binding;
    }
    const { bindings, locals } =
        typeof input === "function"
            ? capture(module, self, checked)
            : { bindings: checked, locals: undefined };
    const configured = { ...module };
    if (current && "parameters" in configured) {
        const remaining = Object.fromEntries(
            Object.entries(current).filter(([name]) => !Object.hasOwn(bindings, name))
        );
        if (Object.keys(remaining).length) configured.parameters = remaining;
        else delete configured.parameters;
    }
    return immutableDefinition({
        ...configured,
        bindings: { ...module.bindings, ...bindings },
        ...(locals && Object.keys(locals).length && { locals: { ...module.locals, ...locals } }),
        ...(typeof input === "function" && { scopes: [...(module.scopes ?? []), scope] }),
    });
}

function upstream<
    const C extends ModuleContract,
    const Mode extends Exclude<UpstreamModule["upstream"], "parentObject" | "export">,
>(contract: C, mode: Mode) {
    const ontology = "ontology" in contract ? contract.ontology : contract;
    return immutableDefinition({ ontology, upstream: mode, imports: { upstream: contract } }) as {
        readonly ontology: ContractIR<C>;
        readonly upstream: Mode;
        readonly imports: { readonly upstream: C };
    };
}
/** Select a separately authorized ontology exported by the same installation.
 * The contract is a request, never evidence that this user has the grant. */
export function moduleOutput<const P extends ModuleProvider, const O extends OntologyIR>(
    source: P,
    contract: O
) {
    if (!contract.id) throw new TypeError("An exported ontology needs a stable ID.");
    return immutableDefinition({
        ontology: contract,
        upstream: "export" as const,
        imports: { upstream: providerOntology(source) },
        bindings: { upstream: source },
    });
}

/** Forward the caller's requests directly to a bound upstream. */
export const proxy = <const C extends ModuleContract>(contract: C) => upstream(contract, "proxy");
/** Cache reads and acknowledge writes only after upstream confirmation. */
export const cachedProxy = <const C extends ModuleContract>(contract: C) => upstream(contract, "cachedProxy");
/** A private intermediate replica. Local predictions and queued writes can flow to children. */
export const replica = <const C extends ModuleContract>(contract: C) => upstream(contract, "replica");

type SelectedNames<L> = L extends readonly (infer N extends string)[] ? N : never;
type KeptObjects<O, S> = S extends readonly string[]
    ? Pick<O, Extract<S[number], keyof O>>
    : {
          -readonly [K in keyof S & keyof O]: O[K] extends { primaryKey: infer P; properties: infer F }
              ? { primaryKey: P; properties: Pick<F, Extract<SelectedNames<S[K]>, keyof F>> }
              : never;
      };

type SelectedLink<L extends OntologyIR["linkTypes"][number], Id> = L extends unknown
    ? (L extends { id: infer Key } ? Key : `${L["source"]["objectType"]}.${L["target"]["name"]}`) extends Id
        ? L
        : never
    : never;
type KeptLinks<IR extends OntologyIR, S extends ModuleExports<IR>> = readonly SelectedLink<
    IR["linkTypes"][number],
    SelectedNames<S["linkTypes"]>
>[];

/** The Type witness follows a closed projection. A new property added to
 * the parent can never appear in a field allowlist by inference. */
export type Projected<IR extends OntologyIR, S extends ModuleExports<IR>> =
    IR extends TypedOntology<infer O extends OntologyDefinition, infer T, infer Id>
        ? TypedOntology<
              {
                  context: O["context"];
                  objectTypes: S extends { objectTypes: infer B } ? KeptObjects<O["objectTypes"], B> : {};
                  actionTypes: Pick<
                      O["actionTypes"],
                      Extract<SelectedNames<S["actionTypes"]>, keyof O["actionTypes"]>
                  >;
                  functions: Pick<
                      O["functions"],
                      Extract<SelectedNames<S["functions"]>, keyof O["functions"]>
                  >;
                  linkTypes: LinkModel<KeptLinks<IR, S>, keyof O["objectTypes"]>;
              },
              Pick<T, Extract<SelectedNames<S["types"]>, keyof T>>,
              Id,
              KeptLinks<IR, S>
          >
        : OntologyIR;

/** Use the same selection for an app's typed import and the restricted binding
 * supplying it. A projected binding forwards to the original authority. */
export function projected<const IR extends OntologyIR, const S extends ModuleExports<NoInfer<IR>>>(
    ontology: IR,
    selection: S
): Projected<IR, S>;
export function projected<
    const P extends ModuleProvider,
    const S extends ModuleExports<NoInfer<ProviderIR<P>>>,
>(
    binding: P,
    selection: S
): {
    readonly ontology: ProviderIR<P>;
    readonly upstream: "proxy";
    readonly imports: { readonly upstream: ProviderIR<P> };
    readonly bindings: { readonly upstream: P };
    readonly exports: S;
};
export function projected(input: OntologyIR | ModuleProvider, selection: ModuleExports): unknown {
    if ("objectTypes" in input) return exportedOntology(input, selection);
    const ontology = providerOntology(input);
    exportedOntology(ontology, selection);
    return immutableDefinition({ ...proxy(ontology), exports: selection, bindings: { upstream: input } });
}

/** A module may be given a provider which itself has outstanding requirements. */
export function requirements(module: ModuleProvider): readonly (readonly string[])[] {
    const paths: string[][] = [];
    const active = new Set<ModuleNode>();
    function visit(node: ModuleProvider, path: string[]) {
        if ("lexical" in node || "signature" in node) return;
        if ("manifest" in node) {
            for (const id of [...moduleSlots({ release: node }).slots].sort()) paths.push([...path, id]);
            return;
        }
        if (active.has(node)) throw new TypeError("Cyclic module dependency at " + path.join("."));
        active.add(node);
        for (const slot of [...moduleSlots(node).slots].sort()) {
            const supplied = Object.hasOwn(node.bindings ?? {}, slot) && node.bindings?.[slot];
            if (!supplied) paths.push([...path, slot]);
            else if (!("origin" in supplied || "constant" in supplied))
                visit("provider" in supplied ? supplied.provider : supplied, [...path, slot]);
        }
        active.delete(node);
    }
    visit(module, []);
    return paths;
}

function selected<T>(items: readonly T[], names: readonly string[] = [], key: (item: T) => string): T[] {
    const pending = new Set(names);
    if (pending.size !== names.length) throw new TypeError("Duplicate module export.");
    const chosen = items.filter((item) => pending.delete(key(item)));
    if (pending.size) throw new TypeError("Unknown module export " + [...pending].join(", "));
    return chosen;
}

/** Compile a public contract without publishing a provider policy, local action code or provider metadata. */
export function exportedOntology(ir: OntologyIR, selection?: ModuleExports): OntologyIR {
    selection ??= {
        types: ir.types.map((t) => t.name),
        objectTypes: ir.objectTypes.map((t) => t.name),
        linkTypes: ir.linkTypes.map(linkTypeId),
        actionTypes: ir.actionTypes.map((t) => t.name),
        functions: ir.functions.map((t) => t.name),
    };
    const objects = selection.objectTypes ?? [];
    const byName = (entry: { name: string }) => entry.name;
    const objectTypes = selected(
        ir.objectTypes,
        Array.isArray(objects) ? objects : Object.keys(objects),
        byName
    ).map((object) => {
        if (Array.isArray(objects)) return object;
        const properties = selected(
            object.properties,
            (objects as Record<string, readonly string[]>)[object.name],
            byName
        );
        if (!properties.some((p) => p.name === object.primaryKey))
            throw new TypeError("Export requires the primary key of " + object.name);
        const { title, ...rest } = object;
        return { ...rest, properties, ...(title && properties.some((p) => p.name === title) && { title }) };
    });
    const linkTypes = selected(ir.linkTypes, selection.linkTypes, linkTypeId);
    const bound = new Map(
        ir.policy?.actions?.map((a) => [a.actionType, new Set(a.bind?.map((b) => b.parameter))])
    );
    const actionTypes = selected(ir.actionTypes, selection.actionTypes, byName).map(
        ({ meta: _, program: _program, prediction: _prediction, ...a }) => ({
            ...a,
            parameters: a.parameters.filter((p) => !bound.get(a.name)?.has(p.name)),
            ...(a.checks && {
                checks: visibleChecks(
                    a.checks,
                    new Set(a.parameters.filter((p) => !bound.get(a.name)?.has(p.name)).map((p) => p.name))
                ),
            }),
        })
    );
    const functions = selected(ir.functions, selection.functions, byName);
    const named = new Map(ir.types.map((type) => [type.name, type.type]));
    const reachable = new Set<string>();
    function include(name: string) {
        if (reachable.has(name)) return;
        const type = named.get(name);
        if (!type) throw new TypeError("Unknown exported type " + name);
        reachable.add(name);
        visit(type);
    }
    function visit(type: TypeDef) {
        switch (type.kind) {
            case "reference":
                return include(type.value.name);
            case "objectReference":
                if (!objectTypes.some((o) => o.name === type.value.objectType))
                    throw new TypeError("Private object reference " + type.value.objectType);
                return;
            case "stream":
            case "list":
                return visit(type.value.elementType);
            case "map":
                visit(type.value.keyType);
                return visit(type.value.valueType);
            case "optional":
            case "encrypted":
                return visit(type.value.type);
            case "result":
                visit(type.value.okType);
                return visit(type.value.errType);
            case "struct":
                return type.value.fields.forEach((f) => visit(f.type));
            case "union":
                return type.value.variants.forEach((f) => visit(f.type));
        }
    }
    for (const type of selected(ir.types, selection.types, byName)) include(type.name);
    for (const object of objectTypes) for (const prop of object.properties) visit(prop.type);
    for (const call of [...actionTypes, ...functions]) {
        for (const param of call.parameters) visit(param.type);
        if (call.returnType) visit(call.returnType);
    }
    if (ir.context?.type) visit(ir.context.type);
    const user = publicUserType(ir, objectTypes);
    if (user) visit(user);
    const actions = new Set(actionTypes.map(byName));
    const { policy: _policy, ...rest } = ir;
    const result: OntologyIR = {
        ...rest,
        types: ir.types.filter((type) => reachable.has(type.name)),
        ...(user && { user }),
        objectTypes: objectTypes.map((object) => projectLifecycle(object, actions)),
        actionTypes,
        functions,
        linkTypes,
    };
    const valid = validate(result);
    if (valid.kind === "err")
        throw new TypeError("Invalid module exports. " + valid.value.map((i) => i.message).join(" "));
    return immutableDefinition(result);
}
