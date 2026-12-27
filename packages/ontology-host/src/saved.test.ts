import { it } from "@effect/vitest";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { automationBuilder, module, schema as s } from "@party-stack/ontology-spec";
import { updateObject } from "@party-stack/ontology-spec/program";
import { and, eq, lte, now, queryBuilder } from "@party-stack/ontology-spec/query";
import {
    and as all,
    exists,
    context,
    eq as is,
    field,
    literal,
    or,
    selectField,
    sub,
} from "@party-stack/ontology-spec/query/ir";
import { build, decodeGraph, encodeGraph } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { Temporal } from "temporal-polyfill";
import { makeHost } from "./index.js";

const saved = { id: s.string(), definition: s.unknown() };
const ruleFields = { ...saved, approved: s.boolean() };
const fields = { id: s.string(), reviewer: s.string(), due: s.timestamp() };
const accessFields = { id: s.string(), reviewer: s.string() };
const candidateFields = { ...fields, expired: s.boolean() };
const actor = (user: string) => is(context("user"), literal(user));
const hiring = s.ontology({
    id: "hiring",
    context: { type: s.struct({ user: s.string() }) },
    objectTypes: {
        Access: s.objectType({ primaryKey: "id", properties: accessFields }),
        Rule: s.objectType({ primaryKey: "id", properties: ruleFields }),
        Candidate: s.objectType({ primaryKey: "id", properties: candidateFields }),
    },
    actionTypes: (scope) => ({
        propose: s.actionType({
            parameters: saved,
            program: (args) => [scope.createObject("Rule", { ...args, approved: false })],
        }),
        grant: s.actionType({
            parameters: accessFields,
            program: (args) => [scope.createObject("Access", args)],
        }),
        approve: s.actionType({
            parameters: { rule: scope.objectReference("Rule"), approved: s.boolean() },
            program: ({ rule, approved }) => [updateObject(rule, { approved })],
        }),
        add: s.actionType({
            parameters: fields,
            program: (args) => [scope.createObject("Candidate", { ...args, expired: false })],
        }),
        schedule: s.actionType({
            parameters: { candidate: scope.objectReference("Candidate") },
            returnType: s.workflowRun(),
        }),
        expire: s.actionType({
            parameters: { candidate: scope.objectReference("Candidate") },
            program: ({ candidate }) => [updateObject(candidate, { expired: true })],
        }),
    }),
    policy: {
        objects: {
            select: [
                sub("access", {
                    from: { source: { objectType: "Access" }, binding: "a" },
                    where: actor("admin"),
                    select: Object.keys(accessFields).map((k) => selectField(k, field("a", k))),
                }),
                sub("rules", {
                    from: { source: { objectType: "Rule" }, binding: "r" },
                    select: Object.keys(ruleFields).map((k) => selectField(k, field("r", k))),
                }),
                sub("candidates", {
                    from: { source: { objectType: "Candidate" }, binding: "c" },
                    where: or(
                        actor("editor"),
                        is(field("c", "reviewer"), context("user")),
                        exists({
                            from: { source: { objectType: "Access" }, binding: "a" },
                            where: all(
                                is(field("a", "id"), field("c", "id")),
                                is(field("a", "reviewer"), context("user"))
                            ),
                            select: [],
                        })
                    ),
                    select: Object.keys(candidateFields).map((k) => selectField(k, field("c", k))),
                }),
            ],
        },
        actions: [
            { actionType: "propose", check: actor("editor") },
            { actionType: "grant", check: actor("admin") },
            { actionType: "approve", check: actor("admin") },
            { actionType: "add", check: actor("editor") },
            { actionType: "schedule", check: actor("robot") },
            { actionType: "expire", check: actor("robot") },
        ],
    },
});
const q = queryBuilder<typeof hiring.Type>();
const approved = q
    .from({ r: "Rule" })
    .where(({ r }) => eq(r.approved, true))
    .select(({ r }) => ({ id: r.id, definition: r.definition }));
const graph = decodeGraph(
    encodeGraph(
        build(
            module({
                ontology: hiring,
                actions: {
                    schedule: {
                        workflow: ({ sleep, invoke, parameters }) => {
                            sleep(150);
                            invoke("expire", parameters);
                        },
                    },
                },
                automations: ({ fromCatalog }) => ({ custom: fromCatalog(approved) }),
            })
        )
    )
);
const expiry = automationBuilder(hiring).onEnter(
    q
        .from({ c: "Candidate" })
        .where(({ c }) => and(eq(c.expired, false), lte(c.due, now())))
        .select(({ c }) => ({ candidate: c.id })),
    { action: "expire" }
);

const setup = Effect.gen(function* () {
    let enabled = true;
    let checks = 0;
    const host = yield* makeHost({
        resolvePrincipal: ({ user }) =>
            Effect.sync(() => {
                checks++;
                return enabled ? { user } : undefined;
            }),
    });
    const plan = yield* host.plan("tenant", graph, { runAs: "robot" });
    yield* host.deploy(plan);
    const app = yield* host.bind("tenant", hiring);
    const { backend: editor } = yield* app.get({ user: "editor" });
    const { backend: admin } = yield* app.get({ user: "admin" });
    const add = (id: string, due: number, reviewer = "robot") =>
        editor.applyAction({
            id: "add-" + id,
            name: "add",
            parameters: { id, due: Temporal.Instant.fromEpochMilliseconds(due), reviewer },
        });
    const propose = editor.applyAction({
        id: "proposal",
        name: "propose",
        parameters: { id: "stale", definition: expiry },
    });
    const approve = (approved: boolean, backend = admin) =>
        backend.applyAction({
            id: crypto.randomUUID(),
            name: "approve",
            parameters: { rule: "stale", approved },
        });
    const expired = editor.query(objectSubset("Candidate")).pipe(
        Effect.map((result) =>
            result.rows
                .filter((r) => r.value.expired)
                .map((r) => r.key)
                .sort((a, b) => String(a).localeCompare(String(b)))
        )
    );
    const settle = Effect.fnUntraced(function* (count: number) {
        for (let i = 0; i < 75; i++) {
            yield* TestClock.adjust(0);
            if ((yield* expired).length >= count) break;
        }
        return yield* expired;
    });
    return {
        plan,
        app,
        add,
        propose,
        approve,
        editor,
        admin,
        expired,
        settle,
        disable: () => {
            enabled = false;
        },
        checks: () => checks,
    };
});

it.effect(
    "only approved definitions run and each temporal read uses the installation's own row policy",
    ({ expect }) =>
        Effect.gen(function* () {
            const { plan, add, propose, approve, editor, expired, settle } = yield* setup;
            expect(plan.nodes[0]?.automations).toEqual([{ name: "custom", kind: "catalog" }]);
            yield* propose;
            expect(yield* Effect.isFailure(approve(true, editor))).toBe(true);
            yield* add("before", 50);
            yield* TestClock.adjust(50);
            expect(yield* expired).toEqual([]);
            yield* approve(true);
            yield* add("mine", 200);
            yield* add("theirs", 200, "editor");
            yield* add("later", 300);
            yield* TestClock.adjust(149);
            expect(yield* expired).toEqual([]);
            yield* TestClock.adjust(1);
            expect(yield* settle(1)).toEqual(["mine"]);
            yield* approve(false);
            yield* TestClock.adjust(500);
            expect(yield* expired).toEqual(["mine"]);
        }).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
);
it.effect("a saved rule cannot keep using a disabled principal when a timer fires", ({ expect }) =>
    Effect.gen(function* () {
        const { add, propose, approve, disable, checks, expired, settle } = yield* setup;
        yield* propose;
        yield* approve(true);
        yield* add("active", 100);
        yield* add("revoked", 200);
        yield* TestClock.adjust(100);
        expect(yield* settle(1)).toEqual(["active"]);
        yield* TestClock.adjust(50);
        disable();
        const before = checks();
        yield* TestClock.adjust(50);
        for (let n = 0; n < 50 && checks() === before; n++) yield* TestClock.adjust(0);
        expect(checks()).toBeGreaterThan(before);
        expect(yield* expired).toEqual(["active"]);
    }).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
);

it.effect("a write to a grant can cause entry without touching the candidate", ({ expect }) =>
    Effect.gen(function* () {
        const { admin, add, propose, approve, settle, expired } = yield* setup;
        yield* propose;
        yield* approve(true);
        yield* add("granted", 100, "editor");
        yield* TestClock.adjust(200);
        expect(yield* expired).toEqual([]);
        yield* admin.applyAction({
            id: "grant",
            name: "grant",
            parameters: { id: "granted", reviewer: "robot" },
        });
        expect(yield* settle(1)).toEqual(["granted"]);
    }).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
);
it.effect(
    "changing a candidate does not invalidate the approval catalog between independent deliveries",
    ({ expect }) =>
        Effect.gen(function* () {
            const { add, propose, approve, settle } = yield* setup;
            yield* propose;
            yield* approve(true);
            for (const id of ["a", "b", "c", "d"]) yield* add(id, 100);
            yield* TestClock.adjust(100);
            expect(yield* settle(4)).toEqual(["a", "b", "c", "d"]);
        }).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
);

it.effect(
    "a saved rule can start a durable action and disabling the rule leaves accepted work intact",
    ({ expect }) =>
        Effect.gen(function* () {
            const { app, editor, approve, add, settle, expired } = yield* setup;
            const definition = { ...expiry, action: "schedule" };
            yield* editor.applyAction({
                id: "defer",
                name: "propose",
                parameters: { id: "stale", definition },
            });
            yield* approve(true);
            yield* add("before", 100);
            yield* add("after", 200);
            const dashboard = yield* (yield* app.get({ user: "robot" })).workflows!;
            const activity = dashboard.backend.query(objectSubset("WorkflowRun"));
            yield* TestClock.adjust(100);
            for (let n = 0; n < 50 && (yield* activity).rows[0]?.value.status !== "sleeping"; n++)
                yield* TestClock.adjust(0);
            expect((yield* activity).rows).toMatchObject([
                { value: { status: "sleeping", requestedBy: "robot" } },
            ]);
            yield* approve(false);
            yield* TestClock.adjust(149);
            expect(yield* expired).toEqual([]);
            yield* TestClock.adjust(1);
            expect(yield* settle(1)).toEqual(["before"]);
            yield* TestClock.adjust(500);
            expect((yield* activity).rows).toMatchObject([{ value: { status: "completed" } }]);
            expect(yield* expired).toEqual(["before"]);
        }).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
);
