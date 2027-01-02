import { it } from "@effect/vitest";
import { readObjects } from "@party-stack/ontology-backend";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import {
    exportedOntology,
    implementOntology,
    recordExpression,
    schema as s,
    privateAction,
    type PrivateModule,
} from "@party-stack/ontology-spec";
import { updateObject } from "@party-stack/ontology-spec/program";
import { eq, field, input, literal, selectField, sub } from "@party-stack/ontology-spec/query/ir";
import { build, encodeGraph, decodeGraph } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { authenticatedHost, session } from "./installation.fixture.js";

const platform = Platform.layer(MemoryRuntime.layer);
const issuer = session("installer");
const id = s.string();
const decision = { id, response: s.string() };
const tickets = s.ontology({
    id: "helpdesk",
    user: s.string(),
    objectTypes: {
        Approval: s.objectType({ primaryKey: "id", properties: { id } }),
        Decision: s.objectType({ primaryKey: "id", properties: decision }),
    },
    actionTypes: ({ createObject }) => ({
        submit: s.actionType({ parameters: { id }, returnType: s.struct({ ticket: s.string() }) }),
        approve: s.actionType({ parameters: { id }, program: (p) => [createObject("Approval", p)] }),
        record: s.actionType({ parameters: decision, program: (p) => [createObject("Decision", p)] }),
    }),
});

// Ordinary private actions can implement a deadline and a private
// admission log without a workflow compiler or runtime registration.
const log = s.ontology({
    id: "audit.receipts",
    objectTypes: {
        Entry: s.objectType({
            primaryKey: "id",
            properties: {
                id,
                action: s.string(),
                status: s.optional(s.string()),
                failure: s.optional(s.string()),
            },
        }),
    },
    actionTypes: ({ createObject, objectReference }) => ({
        track: s.actionType({
            parameters: { id: objectReference("Entry"), status: s.string(), failure: s.optional(s.string()) },
            program: ({ id, ...p }) => [updateObject(id, p)],
        }),
        log: s.actionType({
            parameters: { id, action: s.string() },
            program: (p) => [createObject("Entry", p)],
        }),
        reject: s.actionType({
            parameters: { id, action: s.string() },
            program: (p) => [createObject("Entry", p), createObject("Entry", p)],
        }),
    }),
});
const exports = { objectTypes: ["Entry"] };
const audit = exportedOntology(log, exports);
const entry: PrivateModule = {
    name: "audit",
    state: implementOntology(log),
    exports,
    receive: { accepted: "log", changed: "track" },
};
const send = (actionType: string) =>
    recordExpression({
        subscription: recordExpression({
            actionType: literal(actionType),
            parameters: recordExpression({ id: input("id") }),
        }),
    });
const app = (activity: PrivateModule = entry) =>
    build(
        implementOntology(tickets, {
            actionTypes: {
                submit: privateAction(
                    activity,
                    (_, parameters) => {
                        const reply = (response: string) =>
                            ({
                                parameters,
                                request: {
                                    kind: "applyAction",
                                    action: "record",
                                    parameters: recordExpression({
                                        id: input("id"),
                                        response: literal(response),
                                    }),
                                },
                                onResult: recordExpression({}),
                            }) as const;
                        return {
                            parameters,
                            start: send("pending"),
                            actions: {
                                pending: {
                                    parameters,
                                    request: {
                                        kind: "waitFor",
                                        afterMs: literal(1000),
                                        query: {
                                            select: [
                                                sub("approvals", {
                                                    from: {
                                                        source: { objectType: "Approval" },
                                                        binding: "a",
                                                    },
                                                    where: eq(field("a", "id"), input("id")),
                                                    select: [selectField("id", field("a", "id"))],
                                                }),
                                            ],
                                        },
                                    },
                                    onResult: send("accept"),
                                    onTimeout: send("reject"),
                                },
                                reject: reply("expired"),
                                accept: reply("accepted"),
                            },
                        };
                    },
                    { receipt: "ticket" }
                ),
            },
        })
    );
const submit = (id: string) => ({ name: "submit", id, parameters: { id } });

it.effect(
    "a private subscription races data and time, drains across deployment, and exports only its own contract",
    ({ expect }) =>
        Effect.gen(function* () {
            const host = yield* authenticatedHost();
            const graph = app();
            yield* host.deploy("tickets", decodeGraph(encodeGraph(graph), graph.id), issuer);
            const binding = yield* host.bind("tickets", tickets);
            const open = binding.get({ user: "alice" });
            const client = yield* open;
            const activity = yield* client.openExport(audit);
            const receipt = yield* client.backend.applyAction(submit("soon"));
            expect(receipt.result).toEqual({ ticket: expect.any(String) });
            expect(yield* client.backend.applyAction(submit("soon"))).toEqual(receipt);
            yield* client.backend.applyAction(submit("late"));
            expect((yield* readObjects(activity.backend, objectSubset("Entry"))).rows).toHaveLength(2);
            expect(
                yield* Effect.isFailure(
                    activity.backend.applyAction({
                        id: "attempt",
                        name: "log",
                        parameters: { id: "x", action: "a" },
                    })
                )
            ).toBe(true);
            expect(yield* Effect.isFailure(readObjects(client.backend, objectSubset("Entry")))).toBe(true);
            yield* TestClock.adjust(1);
            yield* host.deploy("tickets", build(implementOntology(tickets)), issuer);
            const reopened = yield* open;
            const approve = (id: string) =>
                reopened.backend.applyAction({ id: "ok-" + id, name: "approve", parameters: { id } });
            yield* approve("soon");
            yield* TestClock.adjust(20);
            const decisions = readObjects(reopened.backend, objectSubset("Decision"));
            // applyAction can commit the Decision before the subscriber
            // checkpoints its receipt. Await that second commit explicitly.
            const after = yield* reopened.openExport(audit);
            const read = readObjects(after.backend, objectSubset("Entry"));
            const settle = (count: number) =>
                Effect.gen(function* () {
                    for (let n = 0; n < 80; n++) {
                        const { rows } = yield* read;
                        if (rows.filter((row) => row.value.status === "completed").length === count)
                            return rows;
                        yield* TestClock.adjust(0);
                    }
                    throw new Error("Expected " + count + " completed tickets.");
                });
            const summaries = yield* settle(1);
            expect(
                summaries.find((r) => r.key === (receipt.result as { ticket: string }).ticket)?.value
            ).toMatchObject({ status: "completed" });
            expect((yield* decisions).rows).toMatchObject([{ value: { id: "soon", response: "accepted" } }]);
            yield* TestClock.adjust(1001);
            yield* settle(2);
            yield* approve("late");
            yield* TestClock.adjust(10);
            expect((yield* decisions).rows.map((r) => r.value)).toEqual(
                expect.arrayContaining([
                    { id: "soon", response: "accepted" },
                    { id: "late", response: "expired" },
                ])
            );
        }).pipe(Effect.provide(platform))
);

it.effect("a private rejection rolls back receipt, private edits and scheduled work together", ({ expect }) =>
    Effect.gen(function* () {
        const host = yield* authenticatedHost();
        const refused = app({ ...entry, receive: { accepted: "reject" } });
        yield* host.deploy("tickets", refused, issuer);
        const binding = yield* host.bind("tickets", tickets);
        const open = binding.get({ user: "alice" });
        const client = yield* open;
        const request = submit("retry");
        expect(yield* Effect.isFailure(client.backend.applyAction(request))).toBe(true);
        expect(
            (yield* readObjects((yield* client.openExport(audit)).backend, objectSubset("Entry"))).rows
        ).toEqual([]);
        yield* TestClock.adjust(2000);
        expect((yield* readObjects(client.backend, objectSubset("Decision"))).rows).toEqual([]);
        yield* host.deploy("tickets", app(), issuer);
        const next = yield* open;
        const receipt = yield* next.backend.applyAction(request);
        expect(
            (yield* readObjects((yield* next.openExport(audit)).backend, objectSubset("Entry"))).rows
        ).toMatchObject([{ value: { action: "submit", id: (receipt.result as { ticket: string }).ticket } }]);
    }).pipe(Effect.provide(platform))
);

it("rejects a handler which asks for a private continuation or a value of the wrong type before installation", ({
    expect,
}) => {
    const state = implementOntology(
        s.ontology({
            id: "audit",
            objectTypes: { Entry: s.objectType({ primaryKey: "id", properties: { id } }) },
            actionTypes: ({ createObject }) => ({
                leak: s.actionType({
                    parameters: { id, continuation: s.unknown() },
                    program: ({ id }) => [createObject("Entry", { id })],
                }),
                invalid: s.actionType({
                    parameters: { id, status: s.integer() },
                    program: ({ id }) => [createObject("Entry", { id })],
                }),
            }),
        })
    );
    const compile = (accepted: string) => app({ ...entry, state, receive: { accepted } });
    expect(() => compile("leak")).toThrow("Unknown event parameter");
    expect(() => compile("invalid")).toThrow("incompatible");
    expect(() => compile("missing")).toThrow("Missing portable receiver");
});
