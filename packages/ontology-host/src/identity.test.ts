import { it } from "@effect/vitest";
import { objectDocument, materializeQuery } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { compose, owned, implementation, schema as s, onEnter } from "@party-stack/ontology-spec";
import { deleteObject, updateObject, subscribe } from "@party-stack/ontology-spec/program";
import { queryBuilder, eq as same } from "@party-stack/ontology-spec/query";
import { eq, field, literal, selectField, sub, user } from "@party-stack/ontology-spec/query/ir";
import { build } from "@party-stack/ontology-storage/module";
import { workflowAction, workflowOntology } from "@party-stack/ontology-subscriptions";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect, Stream } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vite-plus/test";
import { authenticatedHost, session } from "./installation.fixture.js";
import { makeHost } from "./index.js";

const id = s.string();
const directory = s.ontology({
    id: "directory",
    // Public signup, authenticated use. Account rows remain private.
    user: s.optional(s.objectReference("Account")),
    objectTypes: {
        Account: s.objectType({ primaryKey: "id", properties: { id } }),
    },
    actionTypes: (scope) => ({
        signup: s.actionType({
            parameters: { id },
            program: (p) => [scope.createObject("Account", p)],
        }),
        remove: s.actionType({
            parameters: { account: scope.objectReference("Account") },
            program: ({ account }) => [deleteObject(account)],
        }),
    }),
    policy: {
        objects: {
            select: [
                sub("accounts", {
                    from: { source: { objectType: "Account" }, binding: "a" },
                    where: eq(user(), literal("admin")),
                    select: [selectField("id", field("a", "id"))],
                }),
            ],
        },
        actions: [
            { actionType: "signup", check: literal(true) },
            { actionType: "remove", check: eq(user(), literal("admin")) },
        ],
    },
});
const tasks = s.ontology({
    id: "work",
    user: s.optional(s.string()),
    objectTypes: {
        Rule: s.objectType({ primaryKey: "id", properties: { id, trigger: s.subscription() } }),
        Task: s.objectType({ primaryKey: "id", properties: { id, done: s.boolean() } }),
    },
    actionTypes: (scope) => ({
        register: s.actionType({
            parameters: { id, rule: s.subscriptionDefinition() },
            program: ({ id, rule }) => [scope.createObject("Rule", { id, trigger: subscribe(rule) })],
        }),
        add: s.actionType({
            parameters: { id },
            program: ({ id }) => [scope.createObject("Task", { id, done: false })],
        }),
        finish: s.actionType({
            parameters: { task: scope.objectReference("Task") },
            program: ({ task }) => [updateObject(task, { done: true })],
        }),
        schedule: s.actionType({
            parameters: { task: scope.objectReference("Task") },
            returnType: s.workflowRun(),
        }),
    }),
    policy: {
        objects: {
            select: [
                sub("rules", {
                    from: { source: { objectType: "Rule" }, binding: "r" },
                    select: ["id", "trigger"].map((k) => selectField(k, field("r", k))),
                }),
                sub("tasks", {
                    from: { source: { objectType: "Task" }, binding: "t" },
                    select: ["id", "done"].map((key) => selectField(key, field("t", key))),
                }),
            ],
        },
        actions: [
            { actionType: "register", check: eq(user(), literal("alice")) },
            { actionType: "add", check: eq(user(), literal("admin")) },
            { actionType: "finish", check: eq(user(), literal("alice")) },
            { actionType: "schedule", check: eq(user(), literal("alice")) },
        ],
    },
});
const membership = owned(
    compose({
        id: "membership",
        imports: {
            directory: implementation({ ontology: directory }),
            tasks: implementation({
                ontology: tasks,
                actions: {
                    schedule: {
                        component: workflowAction,
                        run: ({ sleep, applyAction, parameters }) => {
                            sleep(100);
                            applyAction("finish", parameters);
                        },
                    },
                },
            }),
        },
    })
);
const app = membership.ontology;
const graph = build(membership);

it.effect.each([true, false])(
    "object identity is checked on wake, even for a private directory (revoke %s)",
    (revoke) =>
        Effect.gen(function* () {
            const host = yield* makeHost();
            yield* host.deploy("app", graph);
            const binding = yield* host.bind("app", app);
            const anonymous = yield* binding.get({});
            for (const id of ["admin", "alice"])
                yield* anonymous.backend.applyAction({ name: "signup", parameters: { id }, id });
            const admin = yield* binding.get({ user: "admin" });
            const alice = yield* binding.get({ user: "alice" });
            yield* admin.backend.applyAction({ id: "new", name: "add", parameters: { id: "t" } });
            expect((yield* alice.backend.query(objectSubset("Account"))).rows).toEqual([]);
            yield* alice.backend.applyAction({ id: "start", name: "schedule", parameters: { task: "t" } });
            const history = (yield* alice.openExport(workflowOntology)).backend.query(
                objectSubset("WorkflowRun")
            );
            function awaitPhase(...phases: string[]) {
                return Effect.gen(function* () {
                    for (let i = 0; i < 100; i++) {
                        const run = (yield* history).rows[0]?.value;
                        if (run && phases.includes(String(run.status))) return run;
                        yield* TestClock.adjust(0);
                    }
                    return (yield* history).rows[0]?.value;
                });
            }
            expect(yield* awaitPhase("sleeping")).toMatchObject({ status: "sleeping" });
            expect((yield* alice.backend.query(objectSubset("Task"))).rows).toHaveLength(1);
            if (revoke) {
                yield* admin.backend.applyAction({
                    id: "remove",
                    name: "remove",
                    parameters: { account: "alice" },
                });
                expect(
                    yield* Effect.isFailure(
                        alice.backend.applyAction({ id: "late", name: "finish", parameters: { task: "t" } })
                    )
                ).toBe(true);
                expect(yield* Effect.isFailure(binding.get({ user: "alice" }))).toBe(true);
                expect((yield* alice.backend.query(objectSubset("Task"))).rows).toEqual([]);
                const rule = onEnter(
                    queryBuilder<typeof app.Type>()
                        .from({ t: "Task" })
                        .where(({ t }) => same(t.done, false))
                        .select(({ t }) => ({ task: t.id })),
                    { actionType: "finish" }
                );
                expect(
                    yield* Effect.isFailure(
                        alice.backend.applyAction({
                            id: "rejected",
                            name: "register",
                            parameters: { id: "old", rule },
                        })
                    )
                ).toBe(true);
                expect((yield* admin.backend.query(objectSubset("Rule"))).rows).toEqual([]);
            }
            yield* TestClock.adjust(1000);
            expect(yield* awaitPhase("failed", "completed")).toMatchObject({
                status: revoke ? "failed" : "completed",
            });
            expect((yield* admin.backend.query(objectSubset("Task"))).rows).toMatchObject([
                { value: { done: !revoke } },
            ]);
        }).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
);

it.effect("an unprovisioned installer cannot create managed objects on first open", () =>
    Effect.gen(function* () {
        const host = yield* authenticatedHost();
        const trigger = onEnter(
            queryBuilder<typeof app.Type>()
                .from({ t: "Task" })
                .where(({ t }) => same(t.done, false))
                .select(({ t }) => ({ task: t.id })),
            { actionType: "finish" }
        );
        const install = build(
            implementation({ ontology: app, objects: { Rule: [{ id: "installed", trigger }] } })
        );
        const installer = session("alice");
        yield* host.deploy("tenant", install, installer);
        const binding = yield* host.bind("tenant", app);
        expect(yield* Effect.isFailure(binding.get({}))).toBe(true);
        yield* host.deploy("tenant", build(implementation({ ontology: app })), installer);
        const signup = yield* binding.get({});
        yield* signup.backend.applyAction({ id: "signup", name: "signup", parameters: { id: "alice" } });
        yield* host.deploy("tenant", install, installer);
        const ready = yield* binding.get({ user: "alice" });
        expect((yield* ready.backend.query(objectSubset("Rule"))).rows).toMatchObject([{ key: "installed" }]);
    }).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
);

it.live.each([false, true])(
    "removing a private user wakes an open view without an edit to its result type (composed %s)",
    (composed) =>
        Effect.gen(function* () {
            const host = yield* makeHost();
            const root = composed ? compose({ id: "workspace", imports: { membership } }) : membership;
            yield* host.deploy("app", build(root));
            const binding = yield* host.bind("app", root.ontology);
            const signup = (yield* binding.get({})).backend;
            for (const id of ["alice", "admin"])
                yield* signup.applyAction({ id, name: "signup", parameters: { id } });
            const admin = (yield* binding.get({ user: "admin" })).backend;
            const alice = (yield* binding.get({ user: "alice" })).backend;
            yield* admin.applyAction({ id: "create", name: "add", parameters: { id: "task" } });
            const stream = alice.liveQuery?.(objectDocument(objectSubset("Task")));
            if (!stream) throw new Error("Expected an authorized maintained view");
            const pull = yield* Stream.toPull(materializeQuery(stream));
            expect(yield* pull).toEqual([{ rows: [{ value: { id: "task", done: false } }] }]);
            yield* admin.applyAction({ id: "remove", name: "remove", parameters: { account: "alice" } });
            expect(yield* pull).toEqual([{ rows: [] }]);
        }).pipe(
            Effect.scoped,
            Effect.provide(Platform.layer(MemoryRuntime.layer)),
            Effect.timeout("4 seconds")
        )
);
