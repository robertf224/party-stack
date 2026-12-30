import {
    immutableDefinition,
    providerOntology,
    restrictEgress,
    schema as s,
} from "@party-stack/ontology-spec";
import { describeModule, moduleFields, matchesModuleInputs } from "./interface.js";
import { contractId, satisfiesModuleVersion } from "./release.js";
import type {
    Module,
    ModuleInputs,
    ModuleRequirements,
    ModuleArguments,
    ModuleInterface,
    ModuleSignature,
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
                    const dynamic =
                        "signature" in provider
                            ? provider.signature.exports?.[0]?.contract === undefined
                            : "dynamic" in provider && !!provider.dynamic;
                    if (
                        dynamic !== (field.contract === undefined) ||
                        !matchesModuleInputs(field.module, actual)
                    )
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

type Signature<I extends RuntimeInputs, O extends OntologyIR | string> = {
    readonly imports?: I;
    readonly exports: { readonly ontology: O };
    readonly build?: never;
};
// Omit build to declare the interface of a module supplied by the caller.
// Only one export is selected when creating an ontology instance.
export function module<const I extends RuntimeInputs = {}, const O extends OntologyIR | string = OntologyIR>(
    definition: Signature<I, O>
): ModuleSignature<I, O extends string ? OntologyIR & { readonly id: O } : O & OntologyIR>;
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
>(definition: Factory<I, E, Out> | Signature<RuntimeInputs, OntologyIR | string>): unknown {
    if (!definition.build) {
        const output = definition.exports.ontology;
        const parameters = definition.imports ?? {};
        const ontology = typeof output === "string" ? s.ontology({ id: output }) : output;
        if (Object.keys(definition.exports).length !== 1)
            throw new TypeError("A module used to create an ontology must declare one ontology export.");
        const signature = describeModule(parameters, {
            ontology: typeof output === "string" ? s.ontologyReference(output) : output,
        });
        moduleFields(signature, "imports");
        moduleFields(signature, "exports");
        return immutableDefinition({ target: ontology, signature, parameters });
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
