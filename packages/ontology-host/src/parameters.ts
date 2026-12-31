import { checkEgressPath } from "@party-stack/ontology-backend/egress";
import { Effect } from "effect";
import { failure } from "./deployments.js";
import type { FollowReference } from "./binding.js";
import type { OpenEgress, OwnedBackendService, OpenedEgress } from "@party-stack/ontology-backend/owned";
import type { ModuleInterface, OntologyReference } from "@party-stack/ontology-spec";

export type ReadInputs = NonNullable<OwnedBackendService["instanceInputs"]>;
export type Arguments = NonNullable<Effect.Success<ReturnType<ReadInputs>>> & {
    readonly egress: OpenEgress;
    readonly open: FollowReference;
};
const invalid = () => failure("InvalidConfiguration", "Missing or incompatible instance input.");
const denied = () => failure("NotFound", "Resource not found.");

/** A use site can further narrow a capability. Its implementation always
 * enforces the issuing authority's original destination and live policy. */
function restrict(client: OpenedEgress, limits: ModuleInterface["imports"][number]["limits"]): OpenedEgress {
    if (!limits) return client;
    const path = (value: string) =>
        Effect.try({
            try: () => checkEgressPath(limits.pathPrefix ?? "/", value),
            catch: denied,
        });
    return Object.freeze<OpenedEgress>({
        check: client.check,
        fetch: (url, init) =>
            !limits.methods || limits.methods.includes(init?.method ?? "GET")
                ? path(url).pipe(Effect.andThen(() => client.fetch(url, init)))
                : Effect.fail(denied()),
        webSocket: (url) =>
            limits.webSocket
                ? path(url).pipe(Effect.andThen(() => client.webSocket(url)))
                : Effect.fail(denied()),
    });
}

/** Map each declared input onto the ordinary handler environment. Neither
 * raw property locators nor the authority used to reopen them reach the guest. */
export const bindParameters = Effect.fnUntraced(function* (
    spec: ModuleInterface | undefined,
    args: Arguments | undefined
) {
    if (!spec) return;
    if (!args) return yield* invalid();
    const fixed: Record<string, ReturnType<OpenEgress>> = Object.create(null);
    const data: Record<string, unknown> = Object.create(null);
    const imports = new Map<OntologyReference, ReturnType<FollowReference>>();
    for (const { name, type, limits } of spec.imports) {
        if (type.kind === "egressReference" || type.kind === "ontologyReference") {
            const ref = args.handles.find((h) => h.name === name)?.ref;
            if (!ref) return yield* invalid();
            if ("egress" in ref) {
                if (type.kind !== "egressReference") return yield* invalid();
                fixed[name] = Effect.map(args.egress(ref), (client) => restrict(client, limits));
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
