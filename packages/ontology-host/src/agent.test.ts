import { it } from "@effect/vitest";
import { materializeQuery } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { makeReplica } from "@party-stack/ontology-replica";
import { compose, implementation, egress, schema as s } from "@party-stack/ontology-spec";
import { user, compileQuery, queryBuilder, count, eq as equals } from "@party-stack/ontology-spec/query";
import {
    user as principal,
    eq,
    equalValues,
    field,
    literal,
    selectField,
    sub,
} from "@party-stack/ontology-spec/query/ir";
import { build, decodeGraph, encodeGraph, module } from "@party-stack/ontology-storage/module";
import { workflowAction, workflowActivity, workflowOntology } from "@party-stack/ontology-subscriptions";
import { MemoryRuntime, Platform, RuntimePartition } from "@party-stack/runtime";
import { Effect, Stream } from "effect";
import { TestClock } from "effect/testing";
import { egressProvider } from "./index.js";
import { makeHost } from "./index.js";

const chat = s.ontology({
    id: "chat",
    user: s.string(),
    objectTypes: {
        Reply: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), owner: s.string(), text: s.string() },
        }),
    },
    functions: {
        respond: s.functionSignature({ parameters: { prompt: s.string() }, returnType: s.string() }),
    },
    actionTypes: ({ createObject }) => ({
        ask: s.actionType({
            parameters: { id: s.string(), prompt: s.string() },
            returnType: s.workflowRun(),
        }),
        save: s.actionType({
            parameters: { id: s.string(), text: s.string() },
            program: (p) => [createObject("Reply", { ...p, owner: user<string>() })],
        }),
    }),
    policy: {
        objects: {
            select: [
                sub("replies", {
                    from: { source: { objectType: "Reply" }, binding: "r" },
                    where: eq(field("r", "owner"), principal()),
                    select: ["id", "owner", "text"].map((k) => selectField(k, field("r", k))),
                }),
            ],
        },
        functions: [{ function: "respond", check: literal(true) }],
        actions: ["ask", "save"].map((actionType) => ({ actionType, check: literal(true) })),
    },
});
const agent = module({
    imports: { model: egress({ methods: ["POST"] }) },
    build({ model }) {
        const messages = implementation({
            ontology: chat,
            functions: { respond: { imports: { model }, run: { javascript: "respond" } } },
            actions: {
                ask: {
                    component: workflowAction,
                    run: ({ parameters, call, applyAction }) => {
                        const text = call("respond", { prompt: parameters.prompt });
                        applyAction("save", { id: parameters.id, text });
                    },
                },
            },
        });
        return { messages, activity: workflowActivity(messages) };
    },
});
const modelHandler = (model: import("@party-stack/ontology-spec").EgressBinding) =>
    implementation({
        ontology: chat,
        functions: {
            respond: {
                imports: { model },
                run: ({ prompt }, { ontology, env }) =>
                    Effect.gen(function* () {
                        const target = yield* ontology.effect.egress.open(env.model);
                        const result = yield* target.fetch("/reply", { method: "POST", body: prompt });
                        return yield* Effect.promise(() => result.text());
                    }),
            },
        },
    });

const launch = Effect.gen(function* () {
    const calls: unknown[] = [];
    const model = egressProvider("inference", {
        version: "one",
        limits: { methods: ["POST"], pathPrefix: "/reply" },
        origin: "https://model.example",
        fetch: (request, grant) =>
            Effect.gen(function* () {
                calls.push([request.url, grant.principal, yield* Effect.promise(() => request.text())]);
                return new Response("Hello");
            }),
    });
    const bindings = agent({ model: model.binding });
    const app = compose({ id: "assistant", imports: bindings });
    const graph = decodeGraph(encodeGraph(build(app)));
    const host = yield* makeHost({
        loadJavaScript: () => Effect.succeed(modelHandler(model.binding).functions),
        providers: [model],
    });
    yield* host.deploy("agent", graph);
    const binding = yield* host.bind("agent", app.ontology);
    const alice = yield* binding.get({ user: "alice" });
    const bob = yield* binding.get({ user: "bob" });
    return { alice, bob, calls, graph };
});
it.effect(
    "chat and activity compose into a single app while runs stay private to the submitting user",
    ({ expect }) =>
        Effect.gen(function* () {
            const { alice, bob, calls, graph } = yield* launch;
            expect(
                Object.values(graph.nodes).filter((node) => node.implementation.kind === "owned")
            ).toHaveLength(1);
            const action = {
                name: "ask",
                id: "first",
                parameters: { id: "one", prompt: "private question" },
            };
            const receipt = yield* alice.backend.applyAction(action);
            expect(yield* alice.backend.applyAction(action)).toEqual(receipt);
            const runs = objectSubset("WorkflowRun");
            for (let tries = 0; tries < 100; tries++) {
                if ((yield* alice.backend.query(runs)).rows[0]?.value.status === "completed") break;
                yield* TestClock.adjust(0);
            }
            const history = (yield* alice.backend.query(runs)).rows;
            expect(history).toMatchObject([{ value: { action: "ask", status: "completed" } }]);
            expect(JSON.stringify(history)).not.toMatch(/private question|continuation|program|input|wake"/);
            expect((yield* alice.backend.query(objectSubset("Reply"))).rows).toMatchObject([
                { value: { text: "Hello", owner: "alice" } },
            ]);
            expect((yield* bob.backend.query(runs)).rows).toEqual([]);
            expect((yield* bob.backend.query(objectSubset("Reply"))).rows).toEqual([]);
            expect(calls).toEqual([["https://model.example/reply", { user: "alice" }, "private question"]]);
        }).pipe(Effect.scoped, Effect.provide(Platform.layer(MemoryRuntime.layer)))
);

it.effect(
    "a composed dashboard streams each requester's totals without downloading workflow rows",
    ({ expect }) =>
        Effect.gen(function* () {
            const { alice, bob } = yield* launch;
            const runs = queryBuilder<typeof workflowOntology.Type>().from({ run: "WorkflowRun" });
            const all = compileQuery({ runs }).document;
            const doc = compileQuery({
                summary: runs
                    .where(({ run }) => equals(run.status, "completed"))
                    .groupBy(({ run }) => ({ action: run.action }))
                    .select(({ action }) => ({ action, total: count() })),
            }).document;
            const dashboard = Effect.fnUntraced(function* (user: string, view: typeof alice) {
                const device = yield* makeReplica({
                    definition: { kind: "static", ir: view.ir },
                    context: view.context,
                    backend: view.backend,
                    live: false,
                }).pipe(
                    Effect.provide(MemoryRuntime.layer),
                    Effect.provideService(RuntimePartition, { owner: user, namespace: "dashboard" })
                );
                const received: unknown[] = [];
                const failure: unknown[] = [];
                yield* materializeQuery(
                    device.liveQuery(doc, { waitFor: "complete", checkpoint: true })
                ).pipe(
                    Stream.runForEach((value) => Effect.sync(() => received.push(value))),
                    Effect.catch((error) => Effect.sync(() => failure.push(error))),
                    Effect.forkScoped
                );
                const settle = (total: number) =>
                    Effect.gen(function* () {
                        const expected = { summary: total ? [{ action: "ask", total }] : [] };
                        for (let i = 0; i < 100 && !failure.length; i++) {
                            if (equalValues(received.at(-1), expected)) break;
                            yield* TestClock.adjust(0);
                        }
                        expect(failure).toEqual([]);
                        expect(received.at(-1)).toEqual(expected);
                        expect(yield* view.backend.query(doc)).toEqual(expected);
                        expect(yield* device.query(all, { readFrom: "local" })).toEqual({ runs: [] });
                    });
                yield* settle(0);
                return { settle, received };
            });
            const left = yield* dashboard("alice", alice);
            const right = yield* dashboard("bob", bob);
            const ask = (view: typeof alice, id: string) =>
                view.backend.applyAction({ id, name: "ask", parameters: { id, prompt: "hello" } });
            yield* ask(alice, "one");
            yield* left.settle(1);
            yield* ask(alice, "two");
            yield* left.settle(2);
            yield* right.settle(0);
            for (const result of right.received) expect(result).toEqual({ summary: [] });
            yield* ask(bob, "other");
            yield* right.settle(1);
            yield* left.settle(2);
        }).pipe(Effect.scoped, Effect.provide(Platform.layer(MemoryRuntime.layer)))
);
