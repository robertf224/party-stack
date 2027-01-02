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
    ObjectAssembly,
    ModuleInputs,
    ModuleRequirements,
    ModuleArguments,
    ModuleSignature,
    TypedModuleSignature,
    ModuleTargets,
    RuntimeInputs,
    OntologyIR,
    ModuleProvider,
    ModuleBinding,
    EgressAuthority,
    EgressBinding,
} from "@party-stack/ontology-spec";

type Exports = Readonly<Record<string, unknown>>;
type Builder<I extends ModuleRequirements, Out = Exports> = (
    inputs: ModuleInputs<I>,
    assembly: ObjectAssembly
) => Out;
type Factory<I extends ModuleRequirements, E extends ModuleRequirements | undefined, Out extends Exports> = {
    readonly imports?: I;
    /** When given, all exported fields must satisfy this portable contract.
     * A source library can omit it and return authoring helpers. */
    readonly exports?: E;
    readonly build: Builder<
        I,
        Out &
            (E extends ModuleRequirements
                ? ModuleArguments<E> & Record<Exclude<keyof Out, keyof E>, never>
                : unknown)
    >;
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

function checker(ir: ModuleSignature, side: "imports" | "exports") {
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
export function checkModuleInputs(ir: ModuleSignature, inputs: Exports) {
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
type DeclaredModule<I extends RuntimeInputs, E extends ModuleTargets> = TypedModuleSignature<I, E> &
    ([SingleName<E>] extends [never] ? unknown : TypedModuleSignature<I, E>["exports"][SingleName<E>]);
/** Declare the public contract once. The same declaration can be used to
 * implement the module now or select a reviewed package in a later action. */
export function moduleSignature<const I extends RuntimeInputs = {}, const E extends Outputs = Outputs>(
    definition: Signature<I, E>
): DeclaredModule<I, Targets<E>>;
export function moduleSignature(definition: Signature<RuntimeInputs, Outputs>): unknown {
    const parameters = definition.imports ?? {};
    // A dynamic export uses its public name as the routing key. An
    // explicitly supplied schema carries its own ID and contract.
    const entries = Object.keys(definition.exports)
        .sort()
        .map((output) => {
            const field = definition.exports[output]!;
            if (!field || typeof field !== "object") throw new TypeError("Expected an ontology export.");
            if (!("ir" in field)) return { output, target: field, field };
            if (field.ir.kind !== "ontologyReference") throw new TypeError("Expected an ontology export.");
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

type Implement<I extends ModuleRequirements, E extends ModuleTargets, Out extends Exports> = Builder<
    I,
    Out & { [K in keyof E]: ModuleProvider } & Record<Exclude<keyof Out, keyof E>, never>
>;

/** The public imports are supplied by the consumer. An implementation can
 * also declare installation dependencies, such as an approved destination.
 * They appear on its installation form without changing the public contract. */
export function module<
    const I extends RuntimeInputs,
    const E extends ModuleTargets,
    const Out extends Exports,
>(declaration: TypedModuleSignature<I, E>, build: Implement<NoInfer<I>, NoInfer<E>, Out>): Module<I, Out>;
export function module<
    const I extends RuntimeInputs,
    const E extends ModuleTargets,
    const Local extends ModuleRequirements,
    const Out extends Exports,
>(
    declaration: TypedModuleSignature<I, E>,
    implementation: {
        readonly imports: Local & Record<Extract<keyof Local, keyof I>, never>;
        readonly build: Implement<NoInfer<I & Local>, NoInfer<E>, Out>;
    }
): Module<I & Local, Out>;
/** Providing inputs constructs a lexical instance. Reusing an export shares that instance. */
export function module<
    const I extends ModuleRequirements = {},
    const E extends ModuleRequirements | undefined = undefined,
    const Out extends Exports = Exports,
>(definition: Factory<I, E, Out>): Module<I, Out>;
export function module<I extends ModuleRequirements, Local extends ModuleRequirements>(
    definition:
        | { readonly imports?: I; readonly exports?: ModuleRequirements; readonly build: Builder<I> }
        | { readonly parameters: I; readonly signature: ModuleSignature },
    implementation?: Builder<I> | { readonly imports: Local; readonly build: Builder<I & Local> }
): unknown {
    if ("signature" in definition) {
        if (!implementation) throw new TypeError("A module implementation requires a build function.");
        const { parameters, signature } = definition;
        if (typeof implementation === "function")
            return assembleModule(parameters, signature, implementation);
        const local = immutableDefinition(implementation.imports);
        for (const key of Object.keys(local))
            if (Object.hasOwn(parameters, key))
                throw new TypeError("Cannot replace a declared import " + key);
        const imports = immutableDefinition({ ...parameters, ...local });
        const installed = immutableDefinition({ ...describeModule(imports), exports: signature.exports });
        return assembleModule(imports, installed, implementation.build);
    }
    if (!definition.build || implementation)
        throw new TypeError("Use moduleSignature to declare a module without a builder.");
    const imports = immutableDefinition(definition.imports ?? {});
    return assembleModule(imports, describeModule(imports, definition.exports), definition.build);
}

function assembleModule<I extends ModuleRequirements>(
    imports: ModuleRequirements,
    signature: ModuleSignature,
    build: Builder<I>
) {
    const accept = checker(signature, "imports");
    const finish = signature.exports ? checker(signature, "exports") : undefined;
    const assemble = (inputs: Exports = {}) => {
        const objects = objectAssembly();
        const result = objects.finish(build(accept(inputs) as ModuleInputs<I>, objects.scope));
        return immutableDefinition(finish ? finish(result) : result);
    };
    return Object.freeze({ imports, signature, build: assemble });
}
