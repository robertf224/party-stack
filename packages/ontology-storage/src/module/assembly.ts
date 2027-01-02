import {
    immutableDefinition,
    providerOntology,
    egress,
    egressAuthority,
    checkedIngress,
    type schema as s,
    Type,
} from "@party-stack/ontology-spec";
import { fingerprint } from "./identity.js";
import {
    describeModule,
    moduleFields,
    matchesModuleInputs,
    matchesOntology,
    moduleOutputs,
    declaredOutput,
} from "./interface.js";
import { objectAssembly } from "./objectAssembly.js";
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
    ModuleBinding,
    EgressAuthority,
    EgressBinding,
} from "@party-stack/ontology-spec";

type Exports = Readonly<Record<string, unknown>>;
type Factory<I extends ModuleRequirements, E extends ModuleRequirements | undefined, Out extends Exports> = {
    readonly imports?: I;
    /** When given, all exported fields must satisfy this portable contract.
     * A source library can omit it and return authoring helpers. */
    readonly exports?: E;
    readonly build: (
        inputs: ModuleInputs<I>,
        assembly: import("@party-stack/ontology-spec").ObjectAssembly
    ) => Out &
        (E extends ModuleRequirements
            ? ModuleArguments<E> & Record<Exclude<keyof Out, keyof E>, never>
            : unknown);
};
// Forwarders preserve the upstream's choice of fixed or discovered schema.
// The empty IR in a dynamic adapter is never a promise of an empty schema.
function providerSurface(provider: ModuleProvider) {
    const seen = new Set<ModuleProvider>();
    while (
        "upstream" in provider &&
        provider.upstream !== "export" &&
        provider.upstream !== "parentObject" &&
        !provider.exports
    ) {
        const source: ModuleBinding | undefined = provider.bindings?.upstream;
        if (!source || "origin" in source || "provider" in source || "constant" in source) break;
        if (seen.has(provider)) throw new TypeError("Cyclic module binding.");
        seen.add(provider);
        provider = source;
    }
    if ("signature" in provider) {
        const output = declaredOutput(provider);
        return { id: output.type.value.ontology, contract: output.contract };
    }
    const target = providerOntology(provider);
    return {
        id: target.id,
        contract: "dynamic" in provider && provider.dynamic ? undefined : contractId(target),
    };
}

function checker(ir: ModuleInterface, side: "imports" | "exports") {
    const { bind } = moduleFields(ir, side);
    const label = side === "imports" ? "input" : "output";
    return (bindings: Exports) => {
        const { values, resources } = bind(bindings, (field, input) => {
            const slot = field.name;
            if (field.type.kind === "ingressReference") return [slot, checkedIngress(input)] as const;
            if (field.type.kind === "ingressAuthorityReference")
                return [slot, checkedIngress(input, true)] as const;
            if (field.type.kind === "egressAuthorityReference") {
                if (
                    !input ||
                    typeof input !== "object" ||
                    !("origin" in input) ||
                    !("delegation" in input) ||
                    input.delegation !== true
                )
                    throw new TypeError("Expected egress authority " + label + " " + slot);
                const grant = input as EgressAuthority;
                return [slot, egressAuthority(grant.origin, grant)] as const;
            }
            if (field.type.kind === "egressReference") {
                if (input && typeof input === "object" && "provider" in input && "source" in input)
                    return [slot, input] as const;
                if (!input || typeof input !== "object" || !("origin" in input))
                    throw new TypeError("Expected egress " + label + " " + slot);
                const grant = input as EgressBinding;
                return [slot, egress(grant.origin, grant)] as const;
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
                const { id, contract } = providerSurface(provider);
                if (!matchesOntology(field, id, contract))
                    throw new TypeError("Incompatible module " + label + " " + slot);
                if (field.module) {
                    const actual =
                        "parameters" in provider && provider.parameters
                            ? describeModule(provider.parameters)
                            : undefined;
                    const sameOutput =
                        !("signature" in provider) ||
                        (field.output === provider.output &&
                            fingerprint(field.module) === fingerprint(provider.signature));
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
                return [slot, provider] as const;
            }
            throw new TypeError("Unknown module resource.");
        });
        return Object.freeze({ ...values, ...Object.fromEntries(resources) });
    };
}

/** Use the exact same checker for a registry install form and an in-process build.
 * It never evaluates a package. Credentials and providers are supplied locally. */
export function checkModuleInputs(ir: ModuleInterface, inputs: Exports) {
    return checker(ir, "imports")(inputs);
}

type Outputs = Readonly<
    Record<
        string,
        | OntologyIR
        | (s.Value & { readonly ir: { readonly kind: "ontologyReference" }; readonly target?: OntologyIR })
    >
>;
type Signature<I extends RuntimeInputs, E extends Outputs> = {
    readonly imports?: I;
    readonly exports: E;
    readonly build?: never;
};
type Targets<E extends Outputs> = {
    readonly [K in keyof E]: E[K] extends OntologyIR
        ? E[K] & { readonly id: NonNullable<E[K]["id"]> }
        : E[K] extends { readonly target: infer T extends OntologyIR }
          ? T
          : K & string;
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
export function module<const I extends RuntimeInputs = {}, const E extends Outputs = Outputs>(
    definition: Signature<I, E>
): DeclaredModule<I, Targets<E>>;
/** Providing inputs constructs a lexical instance. Reusing an export shares that instance. */
export function module<
    const I extends ModuleRequirements = {},
    const E extends ModuleRequirements | undefined = undefined,
    const Out extends Exports = Exports,
>(definition: Factory<I, E, Out>): Module<I, Out>;
export function module<
    I extends ModuleRequirements,
    E extends ModuleRequirements | undefined,
    Out extends Exports,
>(definition: Factory<I, E, Out> | Signature<RuntimeInputs, Outputs>): unknown {
    if (!definition.build) {
        const parameters = definition.imports ?? {};
        // A dynamic export uses its public name as the routing key. An
        // explicitly supplied schema carries its own ID and contract.
        const entries = Object.keys(definition.exports)
            .sort()
            .map((output) => {
                const field = definition.exports[output]!;
                if (!field || typeof field !== "object") throw new TypeError("Expected an ontology export.");
                if (!("ir" in field)) return { output, target: field, field };
                if (field.ir.kind !== "ontologyReference")
                    throw new TypeError("Expected an ontology export.");
                if (field.target) return { output, target: field.target, field: field.target };
                return {
                    output,
                    target: output,
                    field: { ...field, ir: Type.ontologyReference({ ontology: output }) },
                };
            });
        const signature = describeModule(
            parameters,
            Object.fromEntries(entries.map(({ output, field }) => [output, field]))
        );
        moduleOutputs(signature);
        const outputs = entries.map(({ output, target }) => ({ output, signature, parameters, target }));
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
        const objects = objectAssembly();
        const result = objects.finish(build(accept(inputs) as ModuleInputs<I>, objects.scope));
        return immutableDefinition(finish ? finish(result) : result);
    };
    return Object.freeze({ imports, ir, build: assemble });
}
