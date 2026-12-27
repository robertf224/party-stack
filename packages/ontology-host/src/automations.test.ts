import { it } from "@effect/vitest";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { module, owned, memory, schema as s } from "@party-stack/ontology-spec";
import { updateObject } from "@party-stack/ontology-spec/program";
import { and, eq, lte, now, queryBuilder } from "@party-stack/ontology-spec/query";
import { context, eq as is, field, literal, or, selectField, sub } from "@party-stack/ontology-spec/query/ir";
import { build } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { Temporal } from "temporal-polyfill";
import { makeHost } from "./index.js";

const fields = { id: s.string(), owner: s.string(), at: s.timestamp(), sent: s.boolean() };
const ontology = s.ontology({
    id: "timed",
    context: { type: s.struct({ user: s.string() }) },
    objectTypes: { Task: s.objectType({ primaryKey: "id", properties: fields }) },
    actionTypes: (scope) => ({
        add: s.actionType({ parameters: fields, program: (input) => [scope.createObject("Task", input)] }),
        schedule: s.actionType({
            parameters: { task: scope.objectReference("Task") },
            returnType: s.runReference(),
        }),
        finish: s.actionType({
            parameters: { task: scope.objectReference("Task") },
            program: ({ task }) => [updateObject(task, { sent: true })],
        }),
    }),
    policy: {
        objects: {
            select: [
                sub("tasks", {
                    from: { source: { objectType: "Task" }, binding: "t" },
                    where: or(
                        is(context("user"), literal("editor")),
                        is(field("t", "owner"), context("user"))
                    ),
                    select: Object.keys(fields).map((k) => selectField(k, field("t", k))),
                }),
            ],
        },
        actions: [
            { actionType: "add", check: is(context("user"), literal("editor")) },
            {
                actionType: "schedule",
                check: or(is(context("user"), literal("editor")), is(context("user"), literal("robot"))),
            },
            { actionType: "finish", check: is(context("user"), literal("robot")) },
        ],
    },
});
const due = queryBuilder<typeof ontology.Type>()
    .from({ t: "Task" })
    .where(({ t }) => and(eq(t.sent, false), lte(t.at, now())))
    .select(({ t }) => ({ task: t.id }));
const example = module({
    ontology,
    automations: ({ onEnter }) => ({ send: onEnter(due, { action: "finish" }) }),
});
const graph = build(example);
const scheduled = module({
    ontology,
    actions: {
        schedule: {
            workflow: ({ parameters, waitFor, invoke, query }) => {
                waitFor(
                    query
                        .from({ t: "Task" })
                        .where(({ t }) => and(eq(t.id, parameters.task), lte(t.at, now())))
                        .select(({ t }) => ({ id: t.id }))
                );
                invoke("finish", parameters);
            },
        },
    },
});
const platform = Platform.layer(MemoryRuntime.layer);

it.effect("the host requires a service context before installing a protected rule", ({ expect }) =>
    Effect.gen(function* () {
        const host = yield* makeHost();
        expect(yield* Effect.isFailure(host.plan("tasks", graph))).toBe(true);
        expect(yield* Effect.isFailure(host.deploy("tasks", graph))).toBe(true);
        expect(yield* Effect.isFailure(host.current("tasks"))).toBe(true);
        const configured = yield* makeHost({ automationContext: { user: "robot" } });
        expect(
            yield* Effect.isFailure(configured.plan("tasks", build(owned(example, { storage: memory() }))))
        ).toBe(true);
    }).pipe(Effect.provide(platform))
);

it.effect("time wakes an idle automation with its own authority and respects a rollout", ({ expect }) =>
    Effect.gen(function* () {
        const host = yield* makeHost({ automationContext: { user: "robot" } });
        const plan = yield* host.plan("tasks", graph);
        expect(plan.nodes[0]?.automations).toEqual(["send"]);
        yield* host.deploy(plan);
        const binding = yield* host.bind("tasks", ontology);
        const first = yield* binding.get({ user: "editor" });
        for (const [id, owner, at] of [
            ["a", "robot", 100],
            ["b", "editor", 100],
            ["c", "robot", 200],
        ] as const)
            yield* first.backend.applyAction({
                id,
                name: "add",
                parameters: { id, owner, at: Temporal.Instant.fromEpochMilliseconds(at), sent: false },
            });
        expect(
            yield* Effect.isFailure(
                first.backend.applyAction({ id: "try", name: "finish", parameters: { task: "a" } })
            )
        ).toBe(true);
        const rows = (view: typeof first) =>
            view.backend
                .query(objectSubset("Task"))
                .pipe(Effect.map((r) => r.rows.filter((t) => t.value.sent).map((t) => t.key)));
        yield* TestClock.adjust(99);
        expect(yield* rows(first)).toEqual([]);
        yield* TestClock.adjust(1);
        expect(yield* rows(first)).toEqual(["a"]);
        yield* host.deploy("tasks", build(module({ ontology })));
        yield* TestClock.adjust(150);
        const after = yield* binding.get({ user: "editor" });
        expect(yield* rows(after)).toEqual(["a"]);
    }).pipe(Effect.provide(platform))
);

it.effect(
    "the service finishes accepted work after removing the trigger and ignores new rows",
    ({ expect }) =>
        Effect.gen(function* () {
            const host = yield* makeHost({ automationContext: { user: "robot" } });
            const selection = queryBuilder<typeof ontology.Type>()
                .from({ t: "Task" })
                .where(({ t }) => eq(t.sent, false))
                .select(({ t }) => ({ task: t.id }));
            yield* host.deploy(
                "cases",
                build(
                    module({
                        ...scheduled,
                        automations: ({ onEnter }) => ({
                            process: onEnter(selection, { action: "schedule" }),
                        }),
                    })
                )
            );
            const binding = yield* host.bind("cases", ontology);
            const open = binding.get({ user: "editor" });
            const insert = (id: string, owner: string) =>
                Effect.flatMap(open, (view) =>
                    view.backend.applyAction({
                        name: "add",
                        id,
                        parameters: {
                            id,
                            owner,
                            at: Temporal.Instant.fromEpochMilliseconds(500),
                            sent: false,
                        },
                    })
                );
            yield* insert("one", "robot");
            yield* insert("two", "editor");
            yield* TestClock.adjust(100);
            yield* host.deploy("cases", build(module({ ontology })));
            yield* insert("three", "robot");
            yield* TestClock.adjust(501);
            const { backend } = yield* open;
            expect(
                (yield* backend.query(objectSubset("Task"))).rows
                    .filter((r) => r.value.sent)
                    .map((r) => r.key)
            ).toEqual(["one"]);
        }).pipe(Effect.provide(platform))
);

it.effect("a manual submission is authorized and deduplicated before work starts", ({ expect }) =>
    Effect.gen(function* () {
        const input = build(scheduled);
        const unconfigured = yield* makeHost();
        expect(yield* Effect.isFailure(unconfigured.plan("pending", input))).toBe(true);
        const host = yield* makeHost({ automationContext: { user: "robot" } });
        const plan = yield* host.plan("manual", input);
        expect(plan.nodes[0]?.automations).toBeUndefined();
        expect(plan.nodes[0]?.workflows).toEqual(["schedule"]);
        yield* host.deploy(plan);
        const binding = yield* host.bind("manual", ontology);
        const { backend } = yield* binding.get({ user: "editor" });
        const guest = yield* binding.get({ user: "guest" });
        yield* backend.applyAction({
            name: "add",
            id: "new",
            parameters: {
                id: "a",
                owner: "robot",
                at: Temporal.Instant.fromEpochMilliseconds(500),
                sent: false,
            },
        });
        const request = { id: "user-request", name: "schedule", parameters: { task: "a" } };
        expect(yield* Effect.isFailure(guest.backend.applyAction(request))).toBe(true);
        const receipt = yield* backend.applyAction(request);
        expect(receipt).toMatchObject({ outcome: "committed", result: { runId: expect.any(String) } });
        expect(yield* backend.applyAction(request)).toEqual(receipt);
        const sent = backend.query(objectSubset("Task")).pipe(Effect.map((r) => r.rows[0]?.value.sent));
        yield* TestClock.adjust(499);
        expect(yield* sent).toBe(false);
        yield* TestClock.adjust(1);
        expect(yield* sent).toBe(true);
        expect(yield* backend.applyAction(request)).toEqual(receipt);
    }).pipe(Effect.provide(platform))
);
