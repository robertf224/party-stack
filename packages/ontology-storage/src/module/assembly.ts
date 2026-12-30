import {
    immutableDefinition,
    providerOntology,
    restrictEgress,
    schema as s,
} from "@party-stack/ontology-spec";
import { fingerprint } from "./identity.js";
import { describeModule, moduleFields, matchesModuleInputs, moduleOutputs } from "./interface.js";
import { contractId, satisfiesModuleVersion } from "./release.js";
import type {
    Module,
    ModuleInputs,
    ModuleRequirements,
    ModuleArguments,
    ModuleInterface,
    ModuleSignature,
    ModuleTargets,
    RuntimeInputs,
    OntologyIR,
    ModuleProvider,
    EgressBinding,
} from "@party-stack/ontology-spec";

type Exports = Readonly<Record<string, unknown>>;
type Factory<I extends ModuleRequirements, E extends ModuleRequirements | undefined, Out extends Exports> = {
    readonly imports?: I;
    /** When given, all exported fields must satisfy this portable contract.
     * A source library can omit it and return authoring helpers. */
    readonly exports?: E;
    readonly build: (
        inputs: ModuleInputs<I>
    ) => Out &
        (E extends ModuleRequirements
            ? ModuleArguments<E> & Record<Exclude<keyof Out, keyof E>, never>
            : unknown);
};
function checker(ir: ModuleInterface, side: "imports" | "exports") {
    const { fields, names, values, verify } = moduleFields(ir, side);
    const label = side === "imports" ? "input" : "output";
    return (bindings: Exports) => {
        if (!bindings || typeof bindings !== "object" || Array.isArray(bindings))
            throw new TypeError("Expected module " + side);
        const checked: Record<string, unknown> = Object.create(null);
        for (const slot of Object.keys(bindings)) {
            if (!names.has(slot)) throw new TypeError("Unknown module " + label + " " + slot);
        }
        for (const field of fields) {
            const slot = field.name;
            if (!Object.hasOwn(bindings, slot)) {
                if (field.type.kind === "optional") continue;
                throw new TypeError("Missing module " + label + " " + slot);
            }
            const input = bindings[slot];
            if (field.type.kind === "egressReference") {
                if (!input || typeof input !== "object" || !("origin" in input))
                    throw new TypeError("Expected egress " + label + " " + slot);
                checked[slot] = restrictEgress(input as EgressBinding, field.limits ?? {});
            } else if (field.type.kind === "ontologyReference") {
                if (
                    !input ||
                    typeof input !== "object" ||
                    !(
                        "manifest" in input ||
                        "release" in input ||
                        "ontology" in input ||
                        "signature" in input
                    )
                )
                    throw new TypeError("Expected ontology " + label + " " + slot);
                const provider = input as ModuleProvider;
                const target = providerOntology(provider);
                if (
                    target.id !== field.type.value.ontology ||
                    (field.contract && contractId(target) !== field.contract)
                )
                    throw new TypeError("Incompatible module " + label + " " + slot);
                if (field.module) {
                    const actual =
                        "parameters" in provider && provider.parameters
                            ? describeModule(provider.parameters)
                            : undefined;
                    const sameOutput =
                        "signature" in provider
                            ? field.output === provider.output &&
                              fingerprint(field.module) === fingerprint(provider.signature)
                            : ("dynamic" in provider && !!provider.dynamic) ===
                              (field.contract === undefined);
                    if (!sameOutput || !matchesModuleInputs(field.module, actual))
                        throw new TypeError("Incompatible module inputs for " + slot);
                }
                const version =
                    "manifest" in provider
                        ? provider.manifest.version
                        : "release" in provider
                          ? provider.release.manifest.version
                          : "version" in provider
                            ? provider.version
                            : undefined;
                if (!satisfiesModuleVersion(version, field.range))
                    throw new TypeError("Unsatisfied version for module " + label + " " + slot);
                checked[slot] = provider;
            } else checked[slot] = input;
        }
        const data = immutableDefinition(
            Object.fromEntries(
                values.filter((f) => Object.hasOwn(checked, f.name)).map((f) => [f.name, checked[f.name]])
            )
        );
        if (verify(data)._tag === "None") throw new TypeError("Invalid module " + label + " values.");
        // Snapshot mutable configuration. Resource identities must remain the
        // same objects when two slots explicitly share a provider.
        return Object.freeze(Object.assign(checked, data));
    };
}

/** Use the exact same checker for a registry install form and an in-process build.
 * It never evaluates a package. Credentials and providers are supplied locally. */
export function checkModuleInputs(ir: ModuleInterface, inputs: Exports) {
    return checker(ir, "imports")(inputs);
}

type Declarations = Readonly<Record<string, OntologyIR | string>>;
type Signature<I extends RuntimeInputs, E extends Declarations> = {
    readonly imports?: I;
    readonly exports: E;
    readonly build?: never;
};
type Targets<E extends Declarations> = {
    readonly [K in keyof E]: E[K] extends string
        ? OntologyIR & { readonly id: E[K] }
        : E[K] extends OntologyIR
          ? E[K] & { readonly id: NonNullable<E[K]["id"]> }
          : never;
};
type SingleName<E> = string extends keyof E
    ? never
    : {
          [K in keyof E]: Exclude<keyof E, K> extends never ? K : never;
      }[keyof E];
type DeclaredModule<I extends RuntimeInputs, E extends ModuleTargets> = ModuleSignature<I, E> &
    ([SingleName<E>] extends [never] ? unknown : ModuleSignature<I, E>["exports"][SingleName<E>]);
// A signature without a build function describes the required package.
// A module with just one export can also stand in for that projection.
export function module<const I extends RuntimeInputs = {}, const E extends Declarations = Declarations>(
    definition: Signature<I, E>
): DeclaredModule<I, Targets<E>>;
/** A call constructs one lexical instance. Reusing an export shares that instance. */
export function module<
    const I extends ModuleRequirements = {},
    const E extends ModuleRequirements | undefined = undefined,
    const Out extends Exports = Exports,
>(definition: Factory<I, E, Out>): Module<I, Out>;
export function module<
    I extends ModuleRequirements,
    E extends ModuleRequirements | undefined,
    Out extends Exports,
>(definition: Factory<I, E, Out> | Signature<RuntimeInputs, Declarations>): unknown {
    if (!definition.build) {
        const parameters = definition.imports ?? {};
        const entries = Object.keys(definition.exports)
            .sort()
            .map((name) => [name, definition.exports[name]!] as const);
        const signature = describeModule(
            parameters,
            Object.fromEntries(
                entries.map(([name, target]) => [
                    name,
                    typeof target === "string" ? s.ontologyReference(target) : target,
                ])
            )
        );
        moduleOutputs(signature);
        const outputs = entries.map(([output, target]) => ({
            output,
            signature,
            parameters,
            target: typeof target === "string" ? s.ontology({ id: target }) : target,
        }));
        return immutableDefinition({
            signature,
            parameters,
            exports: Object.fromEntries(outputs.map((entry) => [entry.output, entry])),
            ...(outputs.length === 1 && outputs[0]),
        });
    }
    const imports = immutableDefinition(definition.imports ?? {});
    const ir = describeModule(imports, definition.exports);
    const { build } = definition;
    const accept = checker(ir, "imports");
    const finish = ir.exports ? checker(ir, "exports") : undefined;
    const assemble = (inputs: Exports = {}) => {
        const result = build(accept(inputs) as ModuleInputs<I>);
        return immutableDefinition(finish ? finish(result) : result);
    };
    return Object.freeze(Object.assign(assemble, { imports, ir }));
}
