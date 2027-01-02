import { objectExecutor, makeOntologyBackend } from "@party-stack/ontology-backend";
import { schema as s } from "@party-stack/ontology-spec";
import { queryBuilder } from "@party-stack/ontology-spec/query";
import { adapter, egress, implementOntology, provide } from "@party-stack/ontology/module";
import { Effect, Stream } from "effect";
import { add } from "../temp/sum.wasm";

const directory = s.ontology({
    id: "directory",
    user: s.string(),
    objectTypes: { Profile: s.objectType({ primaryKey: "id", properties: { id: s.string() } }) },
});
const directoryAccess = egress("https://directory.example", { pathPrefix: "/api" });
const driver = provide(
    adapter(directory, {
        imports: { service: s.egressReference() },
        run: ({ definition: ontology, env, egress, user }) =>
            Effect.succeed(
                makeOntologyBackend({
                    ir: ontology,
                    name: "directory",
                    sourceId: "directory",
                    execute: objectExecutor(() =>
                        Effect.scoped(
                            Effect.gen(function* () {
                                const remote = yield* egress.open(env.service);
                                const response = yield* remote.fetch(
                                    "/api/me?user=" + encodeURIComponent(String(user))
                                );
                                const id = yield* Effect.promise(() => response.text());
                                return { rows: [{ key: id, value: { id } }], complete: true };
                            })
                        )
                    ),
                    action: () => undefined,
                    executeFunction: () => Effect.void,
                })
            ),
    }),
    { service: directoryAccess }
);
const profile = queryBuilder<typeof directory.Type>()
    .from({ p: "Profile" })
    .select(({ p }) => ({ id: p.id }));
const app = s.ontology({
    id: "team",
    user: s.string(),
    objectTypes: {
        Document: s.objectType({ primaryKey: "id", properties: { id: s.string(), file: s.attachment() } }),
        Note: s.objectType({ primaryKey: "id", properties: { id: s.string(), label: s.string() } }),
    },
    actionTypes: () => ({
        upload: s.actionType({ parameters: {}, returnType: s.string() }),
        remember: s.actionType({ parameters: { id: s.string() }, returnType: s.string() }),
    }),
    functions: {
        preview: s.functionSignature({ parameters: {}, returnType: s.string() }),
        plus: s.functionSignature({
            parameters: { left: s.integer(), right: s.integer() },
            returnType: s.integer(),
        }),
        lookup: s.functionSignature({ parameters: {}, returnType: s.string() }),
        answer: s.functionSignature({
            parameters: {},
            returnType: s.stream(s.struct({ text: s.string(), user: s.string() })),
        }),
        counts: s.functionSignature({ parameters: {}, returnType: s.stream(s.integer()) }),
    },
});
const notes = queryBuilder<typeof app.Type>().from({ note: "Note" });
const files = queryBuilder<typeof app.Type>()
    .from({ doc: "Document" })
    .select(({ doc }) => ({ file: doc.file }));
const api = provide(
    implementOntology(app, {
        imports: { directory },
        actionTypes: {
            upload: {
                mode: "effect",
                run: async (_, ctx) => {
                    const data = await ctx.attachments.create(
                        new Blob(["x".repeat(100_000), "part"], { type: "text/plain" })
                    );
                    const info = await ctx.attachments.metadata(data);
                    await ctx.transaction((tx) => tx.put("Document", { id: "first", file: data }));
                    return info.type + " " + info.size;
                },
            },
            remember: ({ id }, ctx) =>
                Effect.gen(function* () {
                    if (
                        "attachments" in ctx ||
                        "attachments" in ctx.effect ||
                        "egress" in ctx ||
                        "open" in ctx ||
                        "egress" in ctx.effect ||
                        "open" in ctx.effect
                    )
                        throw new Error("Unexpected capability on a snapshot action");
                    const existing = yield* ctx.effect.query(notes);
                    const label = ctx.user + "-" + add(existing.length, 1);
                    return {
                        edits: [
                            { kind: "create" as const, objectType: "Note" as const, value: { id, label } },
                        ],
                        result: label,
                    };
                }),
        },
        functions: {
            preview: async (_, ctx) => {
                const [item] = await ctx.query(files);
                const file = item!.file;
                const info = await Effect.runPromise(ctx.effect.attachments.metadata(file));
                const body = await ctx.attachments.blob(file, { range: { offset: 100_000 } });
                return info.size + " " + (await body.text());
            },
            plus: ({ left, right }) => add(left, right),
            counts: () => Stream.make(1, 2, 3),
            answer: {
                imports: { model: s.egressReference() },
                run: async function* (_, { egress, env, user }) {
                    const remote = await egress.open(env.model);
                    const response = await remote.fetch("/api/stream");
                    const reader = response.body!.getReader();
                    const decoder = new TextDecoder();
                    try {
                        while (true) {
                            const { value, done } = await reader.read();
                            if (done) break;
                            yield { text: decoder.decode(value, { stream: true }), user: user };
                        }
                    } finally {
                        await reader.cancel();
                    }
                },
            },
            lookup: async (_, { open, env, user }) => {
                const remote = await open(env.directory);
                const [record] = await remote.query(profile);
                return user + " saw " + record?.id;
            },
        },
    }),
    { model: directoryAccess }
);
export default provide(api, {
    directory: driver,
});
