import { linkTypeId, validate, type OntologyIR, type TypeDef } from "./ir/index.js";
import { immutableDefinition, type OntologyModule, type ModuleRelease } from "./module.js";
import { referenceTargets } from "./utils/handleTypes.js";
import type { TypedOntology } from "./author.js";
import type { OntologyDefinition } from "./model.js";
import type { OntologyReference } from "./utils/values.js";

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

/** The implementation must be supplied by the host. No provider location,
 * credentials or deployment-specific driver version enters the package. */
export interface ExternalModule<IR extends OntologyIR = OntologyIR> extends ModuleComposition<IR> {
    readonly ontology: IR;
    readonly external: true;
}

export interface PackagedModule<IR extends OntologyIR = OntologyIR> extends Pick<
    ModuleComposition<IR>,
    "exports"
> {
    readonly release: ModuleRelease<IR>;
    readonly storage?: "memory";
}
export interface CachedProxyModule extends ModuleComposition {
    readonly ontology: OntologyIR;
    readonly replica: "cache";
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

/** Satisfy a read-only import with the row that granted access. The contract
 * selects its columns. Code consuming the import can equally use an ordinary
 * backend, without knowledge of how this instance was opened. */
export function referenceSource<const IR extends OntologyIR>(ontology: IR) {
    return immutableDefinition({ ontology, source: "reference" as const });
}
export type ModuleNode = (
    | (Omit<OntologyModule, "functions"> & {
          readonly storage?: "memory";
          /** Inline code survives assembly. The source bundler must replace it before publishing. */
          readonly functions?: Readonly<
              Record<
                  string,
                  NonNullable<OntologyModule["functions"]>[string] | ((...args: never[]) => unknown)
              >
          >;
      })
    | ExternalModule
    | PackagedModule
    | CachedProxyModule
    | ComposedModule
    | ReturnType<typeof referenceSource>
) &
    ModuleComposition & {
        readonly bindings?: Readonly<Record<string, ModuleProvider>>;
    };
export type ModuleProvider = ModuleNode | ModuleRelease | SharedModule;
export interface SharedModule<M extends ModuleNode | ModuleRelease = ModuleNode | ModuleRelease> {
    readonly shared: string;
    readonly module: M;
}

/** A label identifies state inside one installation and inherited partition. Matching digests alone never share. */
export function shared<const M extends ModuleNode | ModuleRelease>(name: string, module: M): SharedModule<M> {
    if (!name.trim()) throw new TypeError("Expected a non-empty shared instance name.");
    return immutableDefinition({ shared: name, module });
}

type ReferenceIds<T, Depth extends 1[] = []> =
    T extends OntologyReference<infer Id>
        ? Id
        : Depth["length"] extends 6
          ? never
          : T extends ReadonlyArray<infer V>
            ? ReferenceIds<V, [1, ...Depth]>
            : T extends object
              ? { [P in keyof T]: ReferenceIds<T[P], [1, ...Depth]> }[keyof T]
              : never;
/** Ontology IDs declared by reference-valued properties, including nested records. */
export type OntologyReferenceTargets<I> =
    I extends TypedOntology<infer O extends OntologyDefinition>
        ? {
              [K in keyof O["objectTypes"]]: ReferenceIds<O["objectTypes"][K]["properties"]>;
          }[keyof O["objectTypes"]]
        : string;
type Slots<M> =
    | (M extends { readonly imports: infer I } ? Keys<I> : never)
    | (M extends CachedProxyModule | ComposedModule
          ? never
          : M extends { readonly release: ModuleRelease }
            ? string
            : M extends { readonly ontology: infer O }
              ? OntologyReferenceTargets<O>
              : never);
type Unbound<M> = Exclude<Slots<M>, M extends { readonly bindings: infer P } ? Keys<P> : never>;

/** The same slot map drives partial provision, resolution and the loader.
 * An inferred slot can also carry an explicit version/contract. */
export function moduleSlots(node: ModuleNode) {
    const ir = "release" in node ? node.release.manifest.ontology : node.ontology;
    // Exports narrow what callers can see, never the implementation's dependencies.
    const targets = "replica" in node || "compose" in node ? new Set<string>() : referenceTargets(ir);
    const imports = "release" in node ? node.release.manifest.imports : node.imports;
    return { targets, slots: new Set([...Object.keys(imports ?? {}), ...targets]) };
}

type Provided<M, B> = Omit<M, "bindings"> & {
    readonly bindings: (M extends { readonly bindings: infer P } ? P : {}) & B;
};

/** Fill any subset of the named imports. Build checks the public IR of every edge, including dynamic contracts. */
export function provide<const M extends ModuleNode, const B extends Readonly<Record<string, ModuleProvider>>>(
    module: M,
    bindings: B & Record<Exclude<keyof B, Unbound<M>>, never>
): Provided<M, B> {
    const { slots } = moduleSlots(module);
    for (const slot of Object.keys(bindings)) {
        if (!slots.has(slot)) throw new TypeError("Unknown import " + slot);
        if (Object.hasOwn(module.bindings ?? {}, slot)) throw new TypeError("Already provided " + slot);
    }
    return immutableDefinition({
        ...module,
        bindings: { ...module.bindings, ...bindings },
    }) as unknown as Provided<M, B>;
}

/** An authorized read-through replica. Writes must be confirmed by the
 * upstream. A device that needs a local outbox opens a replica host. */
export function cachedProxy<const C extends ModuleContract>(contract: C) {
    const value = "ontology" in contract ? contract : { ontology: contract };
    return immutableDefinition({
        ontology: value.ontology,
        replica: "cache" as const,
        imports: { upstream: contract },
    }) as {
        readonly ontology: ContractIR<C>;
        readonly replica: "cache";
        readonly imports: { readonly upstream: C };
    };
}

/** A module may be given a provider which itself has outstanding requirements. */
export function requirements(module: ModuleProvider): readonly (readonly string[])[] {
    const paths: string[][] = [];
    const active = new Set<ModuleNode>();
    function visit(provider: ModuleProvider, path: string[]) {
        const node = "shared" in provider ? provider.module : provider;
        if ("manifest" in node) {
            for (const id of moduleSlots({ release: node }).slots) paths.push([...path, id]);
            return;
        }
        if (active.has(node)) throw new TypeError("Cyclic module dependency at " + path.join("."));
        active.add(node);
        for (const slot of [...moduleSlots(node).slots].sort()) {
            const supplied = Object.hasOwn(node.bindings ?? {}, slot) && node.bindings?.[slot];
            if (supplied) visit(supplied, [...path, slot]);
            else paths.push([...path, slot]);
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
