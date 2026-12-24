import { defineModule, schema as s } from "@party-stack/ontology-spec";
import { createOntology } from "@party-stack/ontology-spec/program";
import { context, field, literal, selectField, sub } from "@party-stack/ontology-spec/query/ir";
import { buildModule } from "@party-stack/ontology-storage/module";

const input = { id: s.string(), text: s.string() };
const parameters = { ...input, author: s.string() };
export const notes = s.ontology({
    id: "notes",
    objectTypes: { Line: s.objectType({ primaryKey: "id", properties: input }) },
    actionTypes: ({ createObject }) => ({
        add: s.actionType({
            parameters: input,
            program: ({ id, text }) => [createObject("Line", { id, text })],
        }),
    }),
});
const fields = { ...parameters, notes: s.ontologyReference(notes) };
export const document = s.ontology({
    id: "document",
    objectTypes: { Line: s.objectType({ primaryKey: "id", properties: input }) },
});
export const imports = { upstream: { ontology: document, version: "^1.0.0" } } as const;
const schema = {
    functions: {
        preview: s.functionSignature({
            parameters: { notes: s.optional(s.ontologyReference(notes)) },
            returnType: s.list(s.string()),
        }),
    },
    id: "pad",
    context: { type: s.struct({ tenant: s.string(), user: s.string() }), partition: [["tenant"]] },
    objectTypes: {
        Run: s.objectType({ primaryKey: "id", properties: fields }),
        Credit: s.objectType({ primaryKey: "id", properties: { id: s.string(), author: s.string() } }),
    },
};
export const contract = s.ontology({
    ...schema,
    actionTypes: { append: s.actionType({ parameters: input }) },
});
const owned = s.ontology({
    ...schema,
    actionTypes: ({ createObject }) => ({
        append: s.actionType({
            parameters,
            program: ({ id, text, author }) => [
                createObject("Run", { id, text, author, notes: createOntology(notes) }),
                createObject("Credit", { id, author }),
            ],
        }),
    }),
    policy: {
        functions: [{ function: "preview", check: literal(true) }],
        objects: {
            select: [
                sub("credits", {
                    from: { source: { objectType: "Credit" }, binding: "c" },
                    select: ["id", "author"].map((p) => selectField(p, field("c", p))),
                }),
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
export const release = buildModule(
    defineModule({
        ontology: owned,
        imports: { ...imports, notes: { ontology: notes, version: "^3.0.0" } },
        functions: { preview: { external: "preview", version: "1" } },
    })
);
