import { makeOntologyBackend } from "@party-stack/ontology-backend";
import { schema as s } from "@party-stack/ontology-spec";
import { queryBuilder } from "@party-stack/ontology-spec/query";
import { adapter, egress, module, provide } from "@party-stack/ontology/module";
import { Effect, Stream } from "effect";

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
    objectTypes: {
        Note: s.objectType({ primaryKey: "id", properties: { id: s.string(), label: s.string() } }),
    },
    actionTypes: () => ({
        remember: s.actionType({ parameters: { id: s.string() }, returnType: s.string() }),
    }),
    functions: {
        lookup: s.functionSignature({ parameters: {}, returnType: s.string() }),
        answer: s.functionSignature({
            parameters: {},
            returnType: s.stream(s.struct({ text: s.string(), user: s.string() })),
        }),
        counts: s.functionSignature({ parameters: {}, returnType: s.stream(s.integer()) }),
    },
});
const notes = queryBuilder<typeof app.Type>().from({ note: "Note" });
const api = module({
    ontology: app,
    imports: { directory },
    egress: { answer: ["model"] },
    actions: {
        remember: ({ id }, { ontology, context }) =>
            Effect.gen(function* () {
                const existing = yield* ontology.effect.query(notes);
                const label = context.user + "-" + existing.length;
                return {
                    edits: [{ kind: "create" as const, objectType: "Note" as const, value: { id, label } }],
                    result: label,
                };
            }),
    },
    functions: {
        counts: () => Stream.make(1, 2, 3),
        answer: async function* (_, { ontology, env, context }) {
            const remote = await ontology.egress.open(env.model);
            const response = await remote.fetch("/api/stream");
            const reader = response.body!.getReader();
            const decoder = new TextDecoder();
            try {
                while (true) {
                    const { value, done } = await reader.read();
                    if (done) break;
                    yield { text: decoder.decode(value, { stream: true }), user: context.user };
                }
            } finally {
                await reader.cancel();
            }
        },
        lookup: async (_, { ontology, env, context }) => {
            const remote = await ontology.open(env.directory);
            const [record] = await remote.query(profile);
            return context.user + " saw " + record?.id;
        },
    },
});
export default provide(api, {
    model: egress("directory", { pathPrefix: "/api" }),
    directory: provide(driver, { service: egress("directory", { pathPrefix: "/api" }) }),
});
