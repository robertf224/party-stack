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
