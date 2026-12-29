import { immutableDefinition, providerOntology, egress } from "@party-stack/ontology-spec";
import { contractId, satisfiesModuleVersion } from "./release.js";
import type {
    Module,
    ModuleInputs,
    ModuleRequirements,
    ModuleArguments,
    ModuleBinding,
} from "@party-stack/ontology-spec";

/** A build-time function from requirements to named resources. Check each input
 * once, including re-exports. The provider retains its identity in each view,
 * so this requires neither a runtime proxy nor an executable package loader. */
export function module<
    const I extends ModuleRequirements = {},
    const Exports extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
>(definition: {
    readonly imports?: I;
    readonly build: (inputs: ModuleInputs<I>) => Exports;
}): Module<I, Exports> {
    const imports = immutableDefinition(definition.imports ?? {}) as I;
    const { build } = definition;
    return Object.freeze({
        imports,
        assemble(inputs: ModuleArguments<I>) {
            const checked: Record<string, ModuleBinding> = Object.create(null);
            for (const slot of Object.keys(inputs)) {
                if (!Object.hasOwn(imports, slot)) throw new TypeError("Unknown module input " + slot);
            }
            for (const [slot, contract] of Object.entries(imports)) {
                const input = Object.hasOwn(inputs, slot) && inputs[slot];
                if (!input) throw new TypeError("Missing module input " + slot);
                if (contract === "egress") {
                    if (!("destination" in input)) throw new TypeError("Expected egress input " + slot);
                    checked[slot] = egress(input.destination, input);
                    continue;
                }
                if ("destination" in input) throw new TypeError("Expected ontology input " + slot);
                checked[slot] = input;
                if (contractId(providerOntology(input)) !== contractId(contract))
                    throw new TypeError("Incompatible module input " + slot);
                const version =
                    "manifest" in input
                        ? input.manifest.version
                        : "release" in input
                          ? input.release.manifest.version
                          : "version" in input
                            ? input.version
                            : undefined;
                if ("ontology" in contract && !satisfiesModuleVersion(version, contract.range))
                    throw new TypeError("Unsatisfied version for module input " + slot);
            }
            return immutableDefinition(build(checked as ModuleInputs<I>));
        },
    });
}
