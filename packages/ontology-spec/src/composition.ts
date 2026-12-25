import { declaredEgress, fixedEgress, type EgressBinding, type EgressUse } from "./egress.js";
import { linkTypeId, validate, type OntologyIR, type TypeDef } from "./ir/index.js";
import { immutableDefinition, type OntologyModule, type ModuleRelease } from "./module.js";
import { referenceTargets, egressTargets } from "./utils/handleTypes.js";
import type { TypedOntology, LinkModel } from "./author.js";
import type { OntologyDefinition } from "./model.js";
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
    | { readonly ontology: IR; readonly version: string };
export type ContractIR<C extends ModuleContract> = C extends { readonly ontology: infer I extends OntologyIR }
    ? I
    : C;
export type ModuleImports = Readonly<Record<string, ModuleContract>>;

/** Ordinary imports and reference targets are supplied together. A stored
 * reference declares a lazy requirement named by its target ontology ID. */
export interface ModuleComposition<IR extends OntologyIR = OntologyIR> {
    readonly imports?: ModuleImports;
    readonly exports?: ModuleExports<IR>;
    readonly version?: string;
}

/** A named deployment binding. The executable, credentials and target version
 * stay on the host. Two slots for the same contract may use different adapters. */
export interface AdapterModule<IR extends OntologyIR = OntologyIR> extends ModuleComposition<IR> {
    readonly ontology: IR;
    readonly adapter: string;
    readonly egress?: readonly string[];
}
type Adaptable = ModuleComposition & {
    readonly ontology: OntologyIR;
    readonly functions?: never;
    readonly indexes?: never;
    readonly migrations?: never;
    readonly storage?: never;
    readonly adapter?: never;
    readonly egress?: never;
    readonly upstream?: never;
    readonly compose?: never;
};
type AdapterOptions<E extends readonly string[]> = { readonly egress: E };
export function adapter<const IR extends OntologyIR, const E extends readonly string[] = []>(
    ontology: IR,
    name: string,
    options?: AdapterOptions<E>
): { readonly ontology: IR; readonly adapter: string; readonly egress: E };
export function adapter<const M extends Adaptable, const E extends readonly string[] = []>(
    contract: M,
    name: string,
    options?: AdapterOptions<E>
): Omit<M, "adapter" | "egress"> & { readonly adapter: string; readonly egress: E };
export function adapter(
    contract: OntologyIR | Adaptable,
    name: string,
    options?: AdapterOptions<readonly string[]>
) {
    if (!name.trim()) throw new TypeError("An adapter must have a binding name.");
    const module = "ontology" in contract ? contract : { ontology: contract };
    const egress = options?.egress ?? [];
    if (egress.some((k) => !k.trim()) || new Set(egress).size !== egress.length)
        throw new TypeError("Expected distinct adapter egress names.");
    return immutableDefinition({ ...module, adapter: name, egress });
}
export type StorageLayout = "isolated" | "shared" | "memory";
/** Separate physical storage per instance. */
export const isolated = () => "isolated" as const;
/** Co-locate sibling instances under an enclosing authority. Row identities remain isolated. */
export const shared = () => "shared" as const;
/** Ephemeral state lasts only for the active instance. */
export const memory = () => "memory" as const;
/** A local implementation of a module. Placement belongs to the binding. */
export function owned<
    const M extends ModuleNode & {
        readonly adapter?: never;
        readonly egress?: never;
        readonly upstream?: never;
        readonly compose?: never;
        readonly storage?: never;
    },
    const S extends StorageLayout = "isolated",
>(module: M, options?: { readonly storage: S }) {
    return immutableDefinition({ ...module, storage: options?.storage ?? "isolated" }) as Omit<
        M,
        "storage"
    > & { readonly storage: S };
}

export interface PackagedModule<IR extends OntologyIR = OntologyIR> extends Pick<
    ModuleComposition<IR>,
    "exports"
> {
    readonly release: ModuleRelease<IR>;
}
export interface UpstreamModule extends ModuleComposition {
    readonly ontology: OntologyIR;
    readonly upstream: "proxy" | "cachedProxy" | "replica" | "parentObject";
    readonly imports: { readonly upstream: ModuleContract };
}
export interface ComposedModule extends ModuleComposition {
    readonly ontology: OntologyIR;
    readonly compose: true;
}
/** Serve one public contract from disjoint, already authorized imports. */
export function compose<const IR extends OntologyIR, const I extends ModuleImports>({
    ontology,
    imports,
}: {
    readonly ontology: IR;
    readonly imports: I;
}) {
    return immutableDefinition({ ontology, imports, compose: true as const });
}

/** A lexical name in one assembly. Only the compiler sees the symbol. A release
 * stores the absolute node path and the scope in which to resolve that path. */
export interface ModuleSelf<IR extends OntologyIR = OntologyIR> {
    readonly lexical: symbol;
    readonly parentObject?: true;
    readonly ontology: IR;
    readonly slot?: string;
}

/** Limit an import to the object through which this instance was opened.
 * The receiving import determines the object type and visible properties. */
export function parentObject<IR extends OntologyIR>(parent: ModuleSelf<IR>) {
    return Object.freeze({ ...parent, parentObject: true as const });
}
export type ModuleNode = (
    | (Omit<OntologyModule, "functions"> & {
          readonly storage?: StorageLayout;
          /** Inline code survives assembly. The source bundler must replace it before publishing. */
          readonly functions?: Readonly<
              Record<
                  string,
                  NonNullable<OntologyModule["functions"]>[string] | ((...args: never[]) => unknown)
              >
          >;
      })
    | AdapterModule
    | (PackagedModule & { readonly storage?: StorageLayout })
    | UpstreamModule
    | ComposedModule
) &
    ModuleComposition & {
        readonly bindings?: Readonly<Record<string, ModuleBinding>>;
        readonly scopes?: readonly symbol[];
    };
export type ModuleBinding = ModuleProvider | EgressBinding;
export type ModuleProvider = ModuleNode | ModuleRelease | SharedModule | ModuleSelf;
export interface SharedModule<M extends ModuleNode | ModuleRelease = ModuleNode | ModuleRelease> {
    readonly shared: string;
    readonly module: M;
}

/** A label identifies state inside one installation and inherited partition. Matching digests alone never share. */
export function share<const M extends ModuleNode | ModuleRelease>(name: string, module: M): SharedModule<M> {
    if (!name.trim()) throw new TypeError("Expected a non-empty shared instance name.");
    return immutableDefinition({ shared: name, module });
}

type ReferenceIds<T, Kind extends "ontology" | "egress", Depth extends 1[] = []> =
    T extends OntologyReference<infer Id>
        ? Kind extends "ontology"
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
                ? { [P in keyof T]: ReferenceIds<T[P], Kind, [1, ...Depth]> }[keyof T]
                : never;
/** Ontology IDs declared by reference-valued properties, including nested records. */
type Targets<I, Kind extends "ontology" | "egress"> =
    I extends TypedOntology<infer O extends OntologyDefinition>
        ? {
              [K in keyof O["objectTypes"]]: ReferenceIds<O["objectTypes"][K]["properties"], Kind>;
          }[keyof O["objectTypes"]]
        : string;
export type OntologyReferenceTargets<I> = Targets<I, "ontology">;
export type EgressReferenceTargets<I> = Targets<I, "egress">;
type FixedSlots<M> = M extends { readonly egress: infer E }
    ? E extends readonly string[]
        ? E[number]
        : E extends Readonly<Record<string, readonly EgressUse[]>>
          ? Extract<E[keyof E][number], string>
          : never
    : never;
type Slots<M> =
    | FixedSlots<M>
    | (M extends { readonly imports: infer I } ? Keys<I> : never)
    | (M extends UpstreamModule | ComposedModule
          ? never
          : M extends { readonly release: ModuleRelease }
            ? string
            : M extends { readonly ontology: infer O }
              ? OntologyReferenceTargets<O> | EgressReferenceTargets<O>
              : never);
type Unbound<M> = Exclude<Slots<M>, M extends { readonly bindings: infer P } ? Keys<P> : never>;

/** The same slot map drives partial provision, resolution and the loader.
 * An inferred slot can also carry an explicit version/contract. */
export function moduleSlots(node: ModuleNode) {
    const ir = "release" in node ? node.release.manifest.ontology : node.ontology;
    // Exports narrow what callers can see, never the implementation's dependencies.
    const targets = "upstream" in node || "compose" in node ? new Set<string>() : referenceTargets(ir);
    const imports = "release" in node ? node.release.manifest.imports : node.imports;
    const properties = "upstream" in node || "compose" in node ? new Set<string>() : egressTargets(ir);
    const fixed =
        "adapter" in node
            ? (node.egress ?? [])
            : fixedEgress(
                  "release" in node
                      ? declaredEgress(node.release.manifest.implementation.functions)
                      : "egress" in node
                        ? node.egress
                        : undefined
              );
    const egress = new Set(properties);
    for (const slot of fixed) {
        if (properties.has(slot))
            throw new TypeError("An egress property already declares binding " + slot + ".");
        egress.add(slot);
    }
    for (const slot of egress)
        if (targets.has(slot) || Object.hasOwn(imports ?? {}, slot))
            throw new TypeError("Ambiguous egress and ontology binding " + slot + ".");
    return {
        targets,
        egress,
        properties,
        slots: new Set([...Object.keys(imports ?? {}), ...targets, ...egress]),
    };
}

// A pulled IR can have dynamic slots. Check concrete authoring sites here
// and recheck decoded releases in moduleSlots and the graph verifier.
type PropertyBinding<M, K> = M extends { readonly ontology: infer O }
    ? string extends EgressReferenceTargets<O>
        ? ModuleBinding
        : K extends EgressReferenceTargets<O>
          ? EgressBinding
          : ModuleProvider
    : ModuleBinding;
type BindingFor<M, K> =
    K extends FixedSlots<M>
        ? EgressBinding
        : M extends { readonly imports: infer I }
          ? K extends keyof I
              ? ModuleProvider
              : PropertyBinding<M, K>
          : PropertyBinding<M, K>;

type Provided<M, B> = Omit<M, "bindings"> & {
    readonly bindings: (M extends { readonly bindings: infer P } ? P : {}) & B;
};

type SelectionFor<M> = M extends { readonly ontology: infer IR extends OntologyIR }
    ? IR
    : M extends { readonly release: ModuleRelease<infer IR> }
      ? IR
      : OntologyIR;
type CheckedBindings<M, B> = B & { [K in keyof B]: K extends Unbound<M> ? BindingFor<M, K> : never };

/** Capture an ordinary variable reused inside a nested assembly. The canonical
 * binding must be a fixed slot of this scope. Never hoist reference instances
 * or give a deployment-wide shared dependency access to a caller's scope. */
function capture(module: ModuleNode, self: ModuleSelf, supplied: Readonly<Record<string, ModuleBinding>>) {
    const names = new Map<ModuleBinding, string>();
    const fixed = (value: ModuleBinding): value is ModuleNode | ModuleRelease =>
        !("destination" in value || "shared" in value || "lexical" in value);
    const { targets } = moduleSlots(module);
    for (const name of Object.keys(supplied).sort()) {
        const value = supplied[name]!;
        if (fixed(value) && !targets.has(name) && !names.has(value)) names.set(value, name);
    }
    const visit = (value: ModuleBinding, owner: ModuleNode, name: string): ModuleBinding => {
        if (!fixed(value)) return value;
        const slot = names.get(value);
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
    return Object.fromEntries(
        Object.entries(supplied).map(([key, value]) => [key, visit(value, module, key)])
    );
}

/** Fill any subset of the named imports. A callback also introduces a lexical
 * scope. A plain map continues to instantiate each occurrence independently. */
export function provide<const M extends ModuleNode, const B extends Readonly<Record<string, ModuleBinding>>>(
    module: M,
    bindings: CheckedBindings<M, B>
): Provided<M, B>;
export function provide<const M extends ModuleNode, const B extends Readonly<Record<string, ModuleBinding>>>(
    module: M,
    assemble: (scope: { readonly self: ModuleSelf<SelectionFor<M>> }) => CheckedBindings<M, B>
): Provided<M, B>;
export function provide(
    module: ModuleNode,
    input:
        | Readonly<Record<string, ModuleBinding>>
        | ((scope: { readonly self: ModuleSelf }) => Readonly<Record<string, ModuleBinding>>)
): unknown {
    const scope = Symbol();
    const ir = "release" in module ? module.release.manifest.ontology : module.ontology;
    const self = Object.freeze({
        lexical: scope,
        ontology: module.exports ? exportedOntology(ir, module.exports) : ir,
    });
    const bindings = typeof input === "function" ? capture(module, self, input({ self })) : input;
    const { slots, egress } = moduleSlots(module);
    for (const slot of Object.keys(bindings)) {
        if (!slots.has(slot)) throw new TypeError("Unknown import " + slot);
        if (egress.has(slot) !== "destination" in bindings[slot]!)
            throw new TypeError("Wrong binding kind for " + slot + ".");
        if (Object.hasOwn(module.bindings ?? {}, slot)) throw new TypeError("Already provided " + slot);
    }
    return immutableDefinition({
        ...module,
        bindings: { ...module.bindings, ...bindings },
        ...(typeof input === "function" && { scopes: [...(module.scopes ?? []), scope] }),
    });
}

function upstream<
    const C extends ModuleContract,
    const Mode extends Exclude<UpstreamModule["upstream"], "parentObject">,
>(contract: C, mode: Mode) {
    const ontology = "ontology" in contract ? contract.ontology : contract;
    return immutableDefinition({ ontology, upstream: mode, imports: { upstream: contract } }) as {
        readonly ontology: ContractIR<C>;
        readonly upstream: Mode;
        readonly imports: { readonly upstream: C };
    };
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
export function projected<const IR extends OntologyIR, const S extends ModuleExports<NoInfer<IR>>>(
    binding: ModuleSelf<IR> | (ModuleNode & { readonly ontology: IR }),
    selection: S
): {
    readonly ontology: IR;
    readonly upstream: "proxy";
    readonly imports: { readonly upstream: IR };
    readonly bindings: { readonly upstream: ModuleProvider };
    readonly exports: S;
};
export function projected(
    input: OntologyIR | ModuleSelf | (ModuleNode & { readonly ontology: OntologyIR }),
    selection: ModuleExports
): unknown {
    if (!("ontology" in input)) return exportedOntology(input, selection);
    const ontology =
        "exports" in input && input.exports
            ? exportedOntology(input.ontology, input.exports)
            : input.ontology;
    exportedOntology(ontology, selection);
    return immutableDefinition({ ...proxy(ontology), exports: selection, bindings: { upstream: input } });
}

/** A module may be given a provider which itself has outstanding requirements. */
export function requirements(module: ModuleProvider): readonly (readonly string[])[] {
    const paths: string[][] = [];
    const active = new Set<ModuleNode>();
    function visit(provider: ModuleProvider, path: string[]) {
        if ("lexical" in provider) return;
        const node = "shared" in provider ? provider.module : provider;
        if ("manifest" in node) {
            for (const id of [...moduleSlots({ release: node }).slots].sort()) paths.push([...path, id]);
            return;
        }
        if (active.has(node)) throw new TypeError("Cyclic module dependency at " + path.join("."));
        active.add(node);
        for (const slot of [...moduleSlots(node).slots].sort()) {
            const supplied = Object.hasOwn(node.bindings ?? {}, slot) && node.bindings?.[slot];
            if (!supplied) paths.push([...path, slot]);
            else if (!("destination" in supplied)) visit(supplied, [...path, slot]);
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
        ({ meta: _, logic: _logic, ...a }) => ({
            ...a,
            parameters: a.parameters.filter((p) => !bound.get(a.name)?.has(p.name)),
            logic: [],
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
    const { policy: _policy, ...rest } = ir;
    const result: OntologyIR = {
        ...rest,
        types: ir.types.filter((type) => reachable.has(type.name)),
        objectTypes,
        actionTypes,
        functions,
        linkTypes,
    };
    const valid = validate(result);
    if (valid.kind === "err")
        throw new TypeError("Invalid module exports. " + valid.value.map((i) => i.message).join(" "));
    return immutableDefinition(result);
}
