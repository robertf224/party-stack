import { makeOntologyBackend } from "@party-stack/ontology-backend";
import { schema as s } from "@party-stack/ontology-spec";
import { queryBuilder } from "@party-stack/ontology-spec/query";
import { adapter, egress, module, provide } from "@party-stack/ontology/module";
import { Effect } from "effect";

const caller = { type: s.struct({ user: s.string() }) };
const directory = s.ontology({
    id: "directory",
    context: caller,
    objectTypes: { Profile: s.objectType({ primaryKey: "id", properties: { id: s.string() } }) },
});
const driver = adapter(
    directory,
    ({ ontology, env, egress }) =>
        Effect.succeed(
            makeOntologyBackend({
                ir: ontology,
                name: "directory",
                sourceId: "directory",
                scan: () =>
                    Effect.scoped(
                        Effect.gen(function* () {
                            const remote = yield* egress.open(env.service);
                            const response = yield* remote.fetch("/api/me");
                            const id = yield* Effect.promise(() => response.text());
                            return { rows: [{ key: id, value: { id } }], complete: true };
                        })
                    ),
                action: () => undefined,
                executeFunction: () => Effect.void,
            })
        ),
    { egress: ["service"] }
);
const profile = queryBuilder<typeof directory.Type>()
    .from({ p: "Profile" })
    .select(({ p }) => ({ id: p.id }));
const app = s.ontology({
    id: "team",
    context: caller,
    functions: { lookup: s.functionSignature({ parameters: {}, returnType: s.string() }) },
});
const api = module({
    ontology: app,
    imports: { directory },
    functions: {
        lookup: async (_, { ontology, env, context }) => {
            const remote = await ontology.open(env.directory);
            const [record] = await remote.query(profile);
            return context.user + " saw " + record?.id;
        },
    },
});
export default provide(api, {
    directory: provide(driver, { service: egress("directory", { pathPrefix: "/api" }) }),
});
