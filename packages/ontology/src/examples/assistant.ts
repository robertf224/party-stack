import { provide } from "@party-stack/ontology-spec";
import { egress, exportedOntology, implementation, schema as s } from "@party-stack/ontology-spec";
import { continueDelivery, updateObject } from "@party-stack/ontology-spec/program";
import { user, eq as equals, queryBuilder } from "@party-stack/ontology-spec/query";
import { user as viewer, eq, field, literal, selectField, sub } from "@party-stack/ontology-spec/query/ir";
import { programAction } from "@party-stack/workflows";

// The agent owns its output. There is no client-facing action to append
// arbitrary text on behalf of the assistant.
const id = s.string();
const requestedBy = s.optional(s.string());
const turn = { id, requestedBy, status: s.string(), failure: s.optional(s.string()) };
const event = { ...turn, delivery: s.optional(s.string()) };
const pending = { ...turn, next: s.optional(s.subscription()) };
const packet = { batchId: id, id, requestedBy, offset: s.integer(), items: s.list(s.string()) };
const mine = (name: string, objectType: string, shape: object, owner = "requestedBy") =>
    sub(name, {
        from: { source: { objectType }, binding: "r" },
        where: eq(field("r", owner), viewer()),
        select: Object.keys(shape).map((k) => selectField(k, field("r", k))),
    });
const answers = s.ontology({
    id: "assistant.output",
    user: id,
    objectTypes: {
        Turn: s.objectType({ primaryKey: "id", properties: pending }),
        TextBatch: s.objectType({ primaryKey: "batchId", properties: packet }),
    },
    actionTypes: ({ createObject, objectReference }) => ({
        start: s.actionType({
            parameters: event,
            program: ({ delivery, ...fields }) => [
                createObject("Turn", { ...fields, next: continueDelivery(delivery) }),
            ],
        }),
        progress: s.actionType({
            parameters: { ...event, id: objectReference("Turn") },
            program: ({ id, delivery, ...changes }) => [
                updateObject(id, { ...changes, next: continueDelivery(delivery) }),
            ],
        }),
        append: s.actionType({ parameters: packet, program: (p) => [createObject("TextBatch", p)] }),
    }),
    policy: { objects: { select: [mine("turns", "Turn", turn), mine("text", "TextBatch", packet)] } },
});
const selection = { objectTypes: { Turn: Object.keys(turn), TextBatch: Object.keys(packet) } };
export const output = exportedOntology(answers, selection);
const reply = programAction(
    {
        name: "answers",
        state: implementation(answers, {
            indexes: ({ ordered }) => ({
                byTurn: ordered("TextBatch", (b) => [b.requestedBy, b.id, b.offset]),
            }),
        }),
        receive: { accepted: "start", changed: "progress", batch: "append" },
        exports: selection,
    },
    { receipt: "runId" }
);

const article = { id, owner: id, text: s.string() };
const question = { topic: id, question: s.string() };
export const chat = s.ontology({
    id: "assistant",
    user: id,
    objectTypes: { Article: s.objectType({ primaryKey: "id", properties: article }) },
    actionTypes: ({ createObject }) => ({
        save: s.actionType({
            parameters: { id, text: s.string() },
            program: (p) => [createObject("Article", { ...p, owner: user<string>() })],
        }),
        ask: s.actionType({ parameters: question, returnType: s.struct({ runId: id }) }),
    }),
    functions: {
        lookup: s.functionSignature({ parameters: { topic: id }, returnType: s.string() }),
        respond: s.functionSignature({
            parameters: { question: id, context: id },
            returnType: s.stream(s.string()),
        }),
    },
    policy: {
        objects: { select: [mine("articles", "Article", article, "owner")] },
        functions: ["lookup", "respond"].map((name) => ({ function: name, check: literal(true) })),
        actions: ["save", "ask"].map((actionType) => ({ actionType, check: literal(true) })),
    },
});

export default provide(
    implementation(chat, {
        actionTypes: {
            ask: reply(({ parameters, call }) => {
                // The read tool and model call use the submitting user's
                // permissions. Only the model function imports an HTTP grant.
                const context = call("lookup", { topic: parameters.topic });
                call("respond", { question: parameters.question, context }, { batchSize: 8, flushMs: 30 });
            }),
        },
        functions: {
            lookup: async ({ topic }, { ontology }) => {
                const selected = queryBuilder<typeof chat.Type>()
                    .from({ a: "Article" })
                    .where(({ a }) => equals(a.id, topic))
                    .select(({ a }) => ({ text: a.text }));
                const [article] = await ontology.query(selected);
                return article?.text ?? "";
            },
            respond: {
                imports: { model: s.egressReference() },
                run: async function* (args, { env, ontology }) {
                    // The model endpoint accepts a question and optional context
                    // as JSON, and streams UTF-8 text.
                    const model = await ontology.egress.open(env.model);
                    const response = await model.fetch("/reply", {
                        method: "POST",
                        body: JSON.stringify(args),
                        headers: { "content-type": "application/json" },
                    });
                    if (!response.ok || !response.body) throw new Error("Unable to generate a reply.");
                    const reader = response.body.getReader();
                    const decoder = new TextDecoder();
                    try {
                        for (;;) {
                            const { done, value } = await reader.read();
                            if (done) break;
                            const text = decoder.decode(value, { stream: true });
                            if (text) yield text;
                        }
                        const rest = decoder.decode();
                        if (rest) yield rest;
                    } finally {
                        try {
                            await reader.cancel();
                        } finally {
                            reader.releaseLock();
                        }
                    }
                },
            },
        },
    }),
    { model: egress("https://model.example", { methods: ["POST"], pathPrefix: "/reply" }) }
);
