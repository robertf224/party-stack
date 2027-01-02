import { Effect } from "effect";
import { failure } from "./deployments.js";
import type { FollowReference } from "./binding.js";
import type { OpenEgress, OwnedBackendService } from "@party-stack/ontology-backend/owned";
import type { ModuleSignature, OntologyReference } from "@party-stack/ontology-spec";

export type ReadInputs = NonNullable<OwnedBackendService["instanceInputs"]>;
export type Arguments = NonNullable<Effect.Success<ReturnType<ReadInputs>>> & {
    readonly egress: OpenEgress;
    readonly open: FollowReference;
};
const invalid = () => failure("InvalidConfiguration", "Missing or incompatible instance input.");
/** Map each declared input onto the ordinary handler environment. Neither
 * raw property locators nor the authority used to reopen them reach the guest. */
export const bindParameters = Effect.fnUntraced(function* (
    spec: ModuleSignature | undefined,
    args: Arguments | undefined
) {
    if (!spec) return;
    if (!args) return yield* invalid();
    const fixed: Record<string, ReturnType<OpenEgress>> = Object.create(null);
    const data: Record<string, unknown> = Object.create(null);
    const imports = new Map<OntologyReference, ReturnType<FollowReference>>();
    for (const { name, type } of spec.imports) {
        if (type.kind === "egressReference" || type.kind === "ontologyReference") {
            const ref = args.handles.find((h) => h.name === name)?.ref;
            if (!ref) return yield* invalid();
            if ("egress" in ref) {
                if (type.kind !== "egressReference") return yield* invalid();
                fixed[name] = args.egress(ref);
            } else {
                if (
                    type.kind !== "ontologyReference" ||
                    (type.value.ontology !== undefined && ref.ontology !== type.value.ontology)
                )
                    return yield* invalid();
                const handle = Object.freeze({ ontology: ref.ontology, id: ref.id });
                data[name] = handle;
                imports.set(handle, args.open(ref));
            }
        } else if (Object.hasOwn(args.values, name))
            data[name] = (args.values as Record<string, unknown>)[name];
    }
    return { fixed, data, imports };
});
