import { linkTypeId, validate, type OntologyIR, type TypeDef } from "./ir/index.js";
import { referenceTarget } from "./ir/ontologyReference.js";
import { immutableDefinition, type OntologyModule, type ModuleRelease } from "./module.js";
import { referenceTargets } from "./utils/handleTypes.js";
import type { TypedOntology, Value } from "./author.js";
import type { OntologyDefinition } from "./model.js";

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

export type ModuleParameters = Readonly<Record<string, Value<string | number | boolean>>>;
export type ModuleContract<IR extends OntologyIR = OntologyIR> =
    | IR
    | { readonly ontology: IR; readonly params: ModuleParameters };
export type ContractIR<C extends ModuleContract> = C extends {
    readonly ontology: infer IR extends OntologyIR;
}
    ? IR
    : C;
export type ContractParams<C> = C extends { readonly params: infer P extends ModuleParameters }
    ? { readonly [K in keyof P]: P[K]["Type"] }
    : never;
export type ModuleImports = Readonly<Record<string, ModuleContract>>;
type ContextKey<IR> = Keys<NonNullable<Model<IR>["context"]>>;

/** The context key determines durable ownership. Params select additional instances within it. */
export interface ModuleComposition<IR extends OntologyIR = OntologyIR> {
    readonly imports?: ModuleImports;
    /** Implement the targets of ontologyReference properties by ontology ID.
     * The handle itself selects the instance. No selector or named import is needed. */
    readonly references?: readonly (ModuleNode | ModuleRelease)[];
    readonly exports?: ModuleExports<IR>;
    readonly key?: readonly (ContextKey<IR> | readonly [ContextKey<IR>, ...string[]])[];
    readonly params?: ModuleParameters;
}

/** External implementations are selected by the operator, never by client-supplied locations. */
export interface ExternalModule<IR extends OntologyIR = OntologyIR> extends ModuleComposition<IR> {
    readonly ontology: IR;
    readonly provider: { readonly name: string; readonly version: string };
}
/** Attach instance selection and visibility to an already packaged implementation.
 * These belong to the graph. The content-addressed leaf stays unchanged. */
export interface PackagedModule<IR extends OntologyIR = OntologyIR> extends ModuleComposition<IR> {
    readonly release: ModuleRelease<IR>;
    readonly storage?: "memory";
}
export interface ReplicaModule extends ModuleComposition {
    readonly ontology: OntologyIR;
    readonly replica: "cache";
    readonly imports: { readonly upstream: ModuleContract };
}
export interface ComposedModule extends ModuleComposition {
    readonly ontology: OntologyIR;
    readonly compose: { readonly fromParent?: string };
}
/** Serve a public contract from disjoint, already authorized imports. A
 * referenced view may also expose selected fields from the single object
 * holding the reference. No lookup by an arbitrary parent key is available. */
export function compose<const IR extends OntologyIR, const I extends Readonly<Record<string, OntologyIR>>>({
    ontology,
    imports,
    fromParent,
}: {
    readonly ontology: IR;
    readonly imports: I;
    readonly fromParent?: Keys<Objects<NoInfer<IR>>>;
}) {
    return immutableDefinition({
        ontology,
        imports,
        compose: { ...(fromParent !== undefined && { fromParent }) },
    });
}
export type ModuleNode = (
    | (OntologyModule & { readonly storage?: "memory" })
    | ExternalModule
    | PackagedModule
    | ReplicaModule
    | ComposedModule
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

type Unbound<M> = M extends { readonly imports: infer I }
    ? Exclude<Keys<I>, M extends { readonly bindings: infer B } ? Keys<B> : never>
    : never;
type Provided<M, B> = Omit<M, "bindings"> & {
    readonly bindings: (M extends { readonly bindings: infer P } ? P : {}) & B;
};

/** Fill any subset of the named imports. Build checks the public IR of every edge, including dynamic contracts. */
export function provide<const M extends ModuleNode, const B extends Readonly<Record<string, ModuleProvider>>>(
    module: M,
    bindings: B & Record<Exclude<keyof B, Unbound<M>>, never>
): Provided<M, B> {
    for (const slot of Object.keys(bindings)) {
        if (!Object.hasOwn(module.imports ?? {}, slot)) throw new TypeError("Unknown import " + slot);
        if (Object.hasOwn(module.bindings ?? {}, slot)) throw new TypeError("Already provided " + slot);
    }
    return immutableDefinition({
        ...module,
        bindings: { ...module.bindings, ...bindings },
    }) as unknown as Provided<M, B>;
}

/** An authorized read-through replica. Writes must be confirmed by the
 * upstream. A device that needs a local outbox opens a replica host. */
export function replicated<const C extends ModuleContract>(contract: C) {
    const value = "ontology" in contract ? contract : { ontology: contract };
    return immutableDefinition({
        ontology: value.ontology,
        replica: "cache" as const,
        imports: { upstream: contract },
        ...("params" in value && { params: value.params }),
    }) as {
        readonly ontology: ContractIR<C>;
        readonly replica: "cache";
        readonly imports: { readonly upstream: C };
    } & (C extends { readonly params: infer P } ? { readonly params: P } : {});
}

/** A module may be given a provider which itself has outstanding requirements. */
export function requirements(module: ModuleProvider): readonly (readonly string[])[] {
    const paths: string[][] = [];
    const active = new Set<ModuleNode>();
    function visit(provider: ModuleProvider, path: string[]) {
        const node = "shared" in provider ? provider.module : provider;
        if ("manifest" in node) {
            for (const id of referenceTargets(node.manifest.ontology)) paths.push([...path, id]);
            return;
        }
        if (active.has(node)) throw new TypeError("Cyclic module dependency at " + path.join("."));
        active.add(node);
        for (const slot of Object.keys(node.imports ?? {}).sort()) {
            const supplied = Object.hasOwn(node.bindings ?? {}, slot) && node.bindings?.[slot];
            if (supplied) visit(supplied, [...path, slot]);
            else paths.push([...path, slot]);
        }
        if (!("replica" in node) && !("compose" in node)) {
            const ir = "release" in node ? node.release.manifest.ontology : node.ontology;
            const needed = referenceTargets(node.exports ? exportedOntology(ir, node.exports) : ir);
            for (const target of node.references ?? []) {
                const id = referenceTarget(
                    "manifest" in target
                        ? target.manifest.ontology
                        : "release" in target
                          ? target.release.manifest.ontology
                          : target.ontology
                );
                if (!needed.delete(id)) throw new TypeError("Unexpected or duplicate reference target " + id);
                visit(target, [...path, id]);
            }
            for (const id of needed) paths.push([...path, id]);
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
