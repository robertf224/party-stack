import { makeFoundryBackend } from "@party-stack/foundry-ontology";
import { projectFoundryUsers } from "@party-stack/foundry-ontology/admin";
import { makeHost, adapterProvider } from "@party-stack/ontology-host";
import { adapter, compose, schema as s } from "@party-stack/ontology-spec";
import { build } from "@party-stack/ontology-storage/module";
import { Effect } from "effect";
import ontology from "../ontology/ontology";
import { foundryUserToUser } from "../ontology/user";

const directory = projectFoundryUsers("User", foundryUserToUser);
// User is an object reference only in the composed app. The native
// authority consumes the same authenticated ID as a scalar.
const contract = { ...ontology, id: "issue-tracker" };
const issues = {
    ...ontology,
    id: "issue-tracker-foundry",
    user: s.string().ir,
    objectTypes: ontology.objectTypes.filter((type) => type.name !== "User"),
};

// The release names the two provider implementations. The scoped host below
// supplies only the credentials of the selected account.
const tracker = build(
    compose({
        ontology: contract,
        imports: { issues: adapter(issues, "issues"), directory: adapter(directory.ir, "directory") },
    })
);

export const openFoundryTracker = Effect.fn("Tracker.foundry")(function* (
    options: Omit<Parameters<typeof makeFoundryBackend>[0], "ir" | "context"> & {
        context: typeof ontology.Type.context;
    }
) {
    const host = yield* makeHost({
        providers: [
            adapterProvider("issues", {
                version: "1",
                open: () => makeFoundryBackend({ ...options, ir: issues }),
            }),
            adapterProvider("directory", {
                version: "1",
                open: () => directory.open(options).pipe(Effect.map((view) => view.backend)),
            }),
        ],
    });
    yield* host.deploy("tracker", tracker);
    const binding = yield* host.bind("tracker", contract);
    return (yield* binding.get(options.context)).backend;
});
