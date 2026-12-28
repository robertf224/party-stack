import { onEnter } from "@party-stack/ontology-spec";
import { module, schema as s } from "@party-stack/ontology-spec";
import { createOntology, updateObject, subscribe } from "@party-stack/ontology-spec/program";
import { eq as equal, queryBuilder } from "@party-stack/ontology-spec/query";
import { context, field, literal, selectField, sub, eq } from "@party-stack/ontology-spec/query/ir";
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
    context: { type: s.struct({ tenant: s.string(), user: s.string() }) },
    objectTypes: {
        Automation: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), subscription: s.subscription() },
        }),

        Run: s.objectType({ primaryKey: "id", properties: fields }),
        Credit: s.objectType({ primaryKey: "id", properties: { id: s.string(), author: s.string() } }),
    },
};
export const contract = s.ontology({
    ...schema,
    actionTypes: {
        register: s.actionType({ parameters: { id: s.string(), definition: s.unknown() } }),
        append: s.actionType({ parameters: input }),
        review: s.actionType({ parameters: { run: s.objectReference("Run") }, returnType: s.workflowRun() }),
        acknowledge: s.actionType({ parameters: { run: s.objectReference("Run") } }),
    },
});
const owned = s.ontology({
    ...schema,
    actionTypes: (scope) => ({
        register: s.actionType({
            parameters: { id: s.string(), definition: s.unknown() },
            program: ({ id, definition }) => [
                scope.createObject("Automation", { id, subscription: subscribe(definition) }),
            ],
        }),
        review: s.actionType({ parameters: { run: s.objectReference("Run") }, returnType: s.workflowRun() }),
        acknowledge: s.actionType({
            parameters: { run: scope.objectReference("Run") },
            program: ({ run }) => [updateObject(run, { text: "acknowledged" })],
        }),
        append: s.actionType({
            parameters,
            program: ({ id, text, author }) => [
                scope.createObject("Run", { id, text, author, notes: createOntology(notes) }),
                scope.createObject("Credit", { id, author }),
            ],
        }),
    }),
    policy: {
        functions: [{ function: "preview", check: literal(true) }],
        objects: {
            select: [
                sub("registered", {
                    from: { source: { objectType: "Automation" }, binding: "a" },
                    where: eq(context("user"), literal("service")),
                    select: ["id", "subscription"].map((p) => selectField(p, field("a", p))),
                }),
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
            { actionType: "register", check: eq(context("user"), literal("service")) },
            { actionType: "review", check: eq(context("user"), literal("service")) },
            { actionType: "acknowledge", check: eq(context("user"), literal("service")) },
            {
                actionType: "append",
                check: literal(true),
                bind: [{ parameter: "author", expression: context("user") }],
            },
        ],
    },
});
const waiting = queryBuilder<typeof owned.Type>()
    .from({ r: "Run" })
    .where(({ r }) => equal(r.text, "gold"))
    .select(({ r }) => ({ run: r.id }));
const held = queryBuilder<typeof owned.Type>()
    .from({ r: "Run" })
    .where(({ r }) => equal(r.text, "hold"))
    .select(({ r }) => ({ run: r.id }));
export const release = buildModule(
    module({
        ontology: owned,
        actions: {
            review: {
                workflow: ({ query, waitFor, invoke, parameters }) => {
                    waitFor(
                        query
                            .from({ c: "Credit" })
                            .where(({ c }) => equal(c.id, "approval"))
                            .select(({ c }) => ({ id: c.id }))
                    );
                    invoke("acknowledge", parameters);
                },
            },
        },
        objects: {
            Automation: [
                { id: "respond", subscription: onEnter(waiting, { actionType: "acknowledge" }) },
                { id: "review", subscription: onEnter(held, { actionType: "review" }) },
            ],
        },
        imports: { ...imports, notes: { ontology: notes, version: "^3.0.0" } },
        functions: { preview: { external: "preview", version: "1" } },
    })
);
