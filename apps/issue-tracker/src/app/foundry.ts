import { makeFoundryBackend } from "@party-stack/foundry-ontology";
import { projectFoundryUsers } from "@party-stack/foundry-ontology/admin";
import { composeBackends } from "@party-stack/ontology-host/projection";
import { schema as s } from "@party-stack/ontology-spec";
import { Effect } from "effect";
import ontology from "../ontology/ontology";
import { foundryUserToUser } from "../ontology/user";

const directory = projectFoundryUsers("User", foundryUserToUser);
// User is an object reference only in the composed app. The native
// authority consumes the same authenticated ID as a scalar.
const issues = {
    ...ontology,
    context: { type: s.struct({ user: s.string() }).ir },
    objectTypes: ontology.objectTypes.filter((type) => type.name !== "User"),
};

/** Clients keep one tracker contract. Only the directory can answer User reads. */
export const openFoundryTracker = Effect.fn("Tracker.foundry")(function* (
    options: Omit<Parameters<typeof makeFoundryBackend>[0], "ir">
) {
    const backend = yield* makeFoundryBackend({ ...options, ir: issues });
    return composeBackends({
        ontology,
        context: options.context,
        imports: {
            issues: { ir: issues, backend },
            directory: yield* directory.open(options),
        },
    });
});
