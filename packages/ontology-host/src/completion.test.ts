import { it } from "@effect/vitest";
import { readObjects } from "@party-stack/ontology-backend";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import {
    exportedOntology,
    implementOntology,
    privateAction,
    recordExpression,
    schema as s,
    type PrivateModule,
} from "@party-stack/ontology-spec";
import { continueDelivery, updateObject } from "@party-stack/ontology-spec/program";
import { eq } from "@party-stack/ontology-spec/query";
import { caseExpression, input, literal } from "@party-stack/ontology-spec/query/ir";
import { build, decodeGraph, encodeGraph } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { programAction } from "@party-stack/workflows";
import { Effect, Scope } from "effect";
import { TestClock } from "effect/testing";
import { authenticatedHost, session } from "./installation.fixture.js";
import { makeDeployments } from "./index.js";

const app = s.ontology({
    id: "printer",
    user: s.string(),
    objectTypes: {},
    actionTypes: {
        print: s.actionType({
            parameters: { label: s.string(), secret: s.string() },
            returnType: s.struct({ ticket: s.string() }),
        }),
    },
});
const event = { id: s.string(), status: s.string(), delivery: s.optional(s.string()) };
const result = s.struct({ label: s.string() });
const history = s.ontology({
    id: "printer.history",
    objectTypes: {
        Print: s.objectType({
            primaryKey: "id",
            properties: {
                id: s.string(),
                status: s.string(),
                next: s.optional(s.subscription()),
                payload: s.optional(result),
            },
        }),
    },
    actionTypes: ({ createObject, objectReference }) => ({
        accept: s.actionType({
            parameters: event,
            program: ({ id, status, delivery }) => [
                createObject("Print", { id, status, next: continueDelivery(delivery) }),
            ],
        }),
        progress: s.actionType({
            parameters: { ...event, id: objectReference("Print") },
            program: ({ id, status, delivery }) => [
                updateObject(id, { status, next: continueDelivery(delivery) }),
            ],
        }),
        save: s.actionType({
            parameters: { id: objectReference("Print"), result },
            program: ({ id, result }) => [updateObject(id, { payload: result })],
        }),
    }),
});
const selection = { objectTypes: { Print: ["id", "status", "payload"] } };
const output = exportedOntology(history, selection);
const activity: PrivateModule = {
    name: "prints",
    state: implementOntology(history),
    exports: selection,
    receive: { accepted: "accept", changed: "progress", completed: "save" },
};
const print = programAction(activity, { receipt: "ticket" });
const graph = build(
    implementOntology(app, {
        actionTypes: {
            print: print(({ parameters, sleep, caseWhen }) => {
                caseWhen(
                    { when: eq(parameters.label, "published"), then: () => sleep(200) },
                    { else: () => sleep(5000) }
                );
                return { label: parameters.label };
            }),
        },
    })
);

it.effect("a private completion action saves only the projected result across restarts", ({ expect }) =>
    Effect.gen(function* () {
        const platform = yield* Platform;
        const disk = yield* Effect.scope;
        const deployments = makeDeployments(
            (yield* platform.acquire({ owner: "printer", namespace: "catalog" })).tables
        );
        const retained = Platform.of({ acquire: (key) => Scope.provide(platform.acquire(key), disk) });
        const open = Effect.fnUntraced(function* (install = false) {
            const host = yield* authenticatedHost({ deployments }).pipe(
                Effect.provideService(Platform, retained)
            );
            if (install)
                yield* host.deploy("print", decodeGraph(encodeGraph(graph), graph.id), session("owner"));
            const client = yield* (yield* host.bind("print", app)).get({ user: "alice" });
            const log = yield* client.openExport(output);
            const read = readObjects(log.backend, objectSubset("Print"));
            const status = Effect.fnUntraced(function* (expected: string) {
                for (let i = 0; i < 50; i++) {
                    const row = (yield* read).rows[0]?.value;
                    if (row?.status === expected) return row;
                    yield* TestClock.adjust(0);
                }
                throw new Error("Expected status " + expected);
            });
            return { client, log, status };
        });
        const id = yield* Effect.scoped(
            Effect.gen(function* () {
                const { client, log, status } = yield* open(true);
                const receipt = yield* client.backend.applyAction({
                    name: "print",
                    id: "one",
                    parameters: { label: "published", secret: "omitted" },
                });
                const id = (receipt.result as { ticket: string }).ticket;
                expect(yield* status("sleeping")).toEqual({ id, status: "sleeping" });
                expect(
                    yield* Effect.isFailure(
                        log.backend.applyAction({
                            id: "spoof",
                            name: "save",
                            parameters: { id, result: { label: "injected" } },
                        })
                    )
                ).toBe(true);
                return id;
            })
        );
        const completed = { id, status: "completed", payload: { label: "published" } };
        yield* Effect.scoped(
            Effect.gen(function* () {
                const { status } = yield* open();
                yield* TestClock.adjust(200);
                expect(yield* status("completed")).toEqual(completed);
            })
        );
        const { status } = yield* open();
        expect(yield* status("completed")).toEqual(completed);
    }).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
);

it("checks each terminal projection against the private result, including an unchosen branch", ({
    expect,
}) => {
    const output = recordExpression({ label: input("label") });
    const compile = (other?: typeof output, receiver = activity) => {
        const impl = implementOntology(app, {
            actionTypes: {
                print: privateAction(
                    receiver,
                    (_, parameters) => ({
                        parameters,
                        start: recordExpression({
                            subscription: recordExpression({
                                actionType: literal("choose"),
                                parameters: recordExpression({
                                    label: input("label"),
                                    secret: input("secret"),
                                }),
                            }),
                        }),
                        actions: {
                            choose: {
                                parameters,
                                request: { kind: "sleep", milliseconds: literal(1) },
                                onResult: caseExpression({
                                    branches: [
                                        {
                                            condition: literal(true),
                                            result: recordExpression({ result: output }),
                                        },
                                    ],
                                    else: recordExpression(other ? { result: other } : {}),
                                }),
                            },
                        },
                    }),
                    { receipt: "ticket" }
                ),
            },
        });
        return build(impl);
    };
    expect(() => compile(output)).not.toThrow();
    const headless = s.ontology({ id: "audit", objectTypes: {} });
    expect(() =>
        compile(output, { name: "audit", state: implementOntology(headless), receive: { completed: "save" } })
    ).toThrow(/requires a subscription owner/);
    for (const bad of [
        undefined,
        recordExpression({ label: literal(1) }),
        recordExpression({ label: input("label"), secret: input("secret") }),
    ])
        expect(() => compile(bad)).toThrow(/terminal output/);
    expect(() =>
        compile(output, { ...activity, receive: { ...activity.receive, completed: "progress" } })
    ).toThrow(/result struct/);
    expect(() => compile(output, { ...activity, exports: { ...selection, actionTypes: ["save"] } })).toThrow(
        /receivers must be private/
    );
});
