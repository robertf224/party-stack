import { defineModule, schema as s } from "@party-stack/ontology-spec";
import { context, field, literal, selectField, sub } from "@party-stack/ontology-spec/query/ir";
import { buildModule } from "@party-stack/ontology-storage/module";

const input = { id: s.string(), text: s.string() };
const fields = { ...input, author: s.string() };
const schema = {
    id: "pad",
    context: { type: s.struct({ tenant: s.string(), user: s.string() }) },
    objectTypes: { Run: s.objectType({ primaryKey: "id", properties: fields }) },
};
export const contract = {
    ontology: s.ontology({ ...schema, actionTypes: { append: s.actionType({ parameters: input }) } }),
    params: { document: s.string() },
};
const owned = s.ontology({
    ...schema,
    actionTypes: ({ createObject }) => ({
        append: s.actionType({
            parameters: fields,
            program: ({ id, text, author }) => [createObject("Run", { id, text, author })],
        }),
    }),
    policy: {
        objects: {
            select: [
                sub("runs", {
                    from: { source: { objectType: "Run" }, binding: "r" },
                    select: Object.keys(fields).map((p) => selectField(p, field("r", p))),
                }),
            ],
        },
        actions: [
            {
                actionType: "append",
                check: literal(true),
                bind: [{ parameter: "author", expression: context("user") }],
            },
        ],
    },
});
export const release = buildModule(defineModule({ ontology: owned }));
