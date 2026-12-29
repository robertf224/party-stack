import { it } from "@effect/vitest";
import { materializeQuery } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { onEnter } from "@party-stack/ontology-spec";
import { implementation, schema as s } from "@party-stack/ontology-spec";
import { updateObject, subscribe, lookup, deleteObject } from "@party-stack/ontology-spec/program";
import { and, eq, lte, now, queryBuilder, compileQuery } from "@party-stack/ontology-spec/query";
import {
    and as all,
    exists,
    user,
    eq as is,
    field,
    literal,
    or,
    selectField,
    sub,
} from "@party-stack/ontology-spec/query/ir";
import { build, decodeGraph, encodeGraph } from "@party-stack/ontology-storage/module";
import { workflowAction, workflowOntology } from "@party-stack/ontology-subscriptions";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect, Stream } from "effect";
import { TestClock } from "effect/testing";
import { Temporal } from "temporal-polyfill";
import { authenticatedHost, session } from "./installation.fixture.js";

const saved = { id: s.string(), definition: s.subscriptionDefinition() };
const ruleFields = { ...saved, subscription: s.optional(s.subscription()) };
const fields = { id: s.string(), reviewer: s.string(), due: s.timestamp() };
const accessFields = { id: s.string(), reviewer: s.string() };
const candidateFields = { ...fields, expired: s.boolean() };
const actor = (id: string) => is(user(), literal(id));
const hiring = s.ontology({
    id: "hiring",
    user: s.optional(s.objectReference("Account")),

    objectTypes: {
        Account: s.objectType({ primaryKey: "id", properties: { id: s.string() } }),
        Access: s.objectType({ primaryKey: "id", properties: accessFields }),
        Rule: s.objectType({ primaryKey: "id", properties: ruleFields }),
        Candidate: s.objectType({ primaryKey: "id", properties: candidateFields }),
    },
    actionTypes: (scope) => ({
        signup: s.actionType({
            parameters: { id: s.string() },
            program: (p) => [scope.createObject("Account", p)],
        }),
        remove: s.actionType({
            parameters: { account: scope.objectReference("Account") },
            program: ({ account }) => [deleteObject(account)],
        }),
        propose: s.actionType({
            parameters: saved,
            program: (args) => [scope.createObject("Rule", args)],
        }),
        grant: s.actionType({
            parameters: accessFields,
            program: (args) => [scope.createObject("Access", args)],
        }),
        revoke: s.actionType({
            parameters: { access: scope.objectReference("Access") },
            program: ({ access }) => [deleteObject(access)],
        }),
        approve: s.actionType({
            parameters: { rule: scope.objectReference("Rule") },
            program: ({ rule }) => [updateObject(rule, { subscription: subscribe(lookup(rule).definition) })],
        }),
        withdraw: s.actionType({
            parameters: { rule: scope.objectReference("Rule") },
            program: ({ rule }) => [deleteObject(rule)],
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
                sub("accounts", {
                    from: { source: { objectType: "Account" }, binding: "a" },
                    where: actor("admin"),
                    select: [selectField("id", field("a", "id"))],
                }),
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
                        is(field("c", "reviewer"), user()),
                        exists({
                            from: { source: { objectType: "Access" }, binding: "a" },
                            where: all(
                                is(field("a", "id"), field("c", "id")),
                                is(field("a", "reviewer"), user())
                            ),
                            select: [],
                        })
                    ),
                    select: Object.keys(candidateFields).map((k) => selectField(k, field("c", k))),
                }),
            ],
        },
        actions: [
            { actionType: "signup", check: literal(true) },
            { actionType: "remove", check: actor("admin") },
            { actionType: "propose", check: actor("editor") },
            { actionType: "grant", check: actor("admin") },
            { actionType: "revoke", check: actor("admin") },
            { actionType: "approve", check: actor("robot") },
            { actionType: "withdraw", check: actor("robot") },
            { actionType: "add", check: actor("editor") },
            { actionType: "schedule", check: actor("robot") },
            { actionType: "expire", check: actor("robot") },
        ],
    },
});
const q = queryBuilder<typeof hiring.Type>();
const graph = decodeGraph(
    encodeGraph(
        build(
            implementation({
                ontology: hiring,
                actions: {
                    schedule: {
                        component: workflowAction,
                        run: ({ sleep, applyAction, parameters }) => {
                            sleep(150);
                            applyAction("expire", parameters);
                        },
                    },
                },
            })
        )
    )
);
const expiry = onEnter(
    q
        .from({ c: "Candidate" })
        .where(({ c }) => and(eq(c.expired, false), lte(c.due, now())))
        .select(({ c }) => ({ candidate: c.id })),
    { actionType: "expire" }
);

const install = Effect.fnUntraced(function* (installer: string) {
    const host = yield* authenticatedHost();
    const plan = yield* host.plan("tenant", graph, session(installer));
    yield* host.deploy(plan, session(installer));
    const app = yield* host.bind("tenant", hiring);
    const publicView = yield* app.get({});
    for (const id of ["editor", "admin", "robot"])
        yield* publicView.backend.applyAction({ id: "signup-" + id, name: "signup", parameters: { id } });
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
    const { backend: robot } = yield* app.get({ user: "robot" });
    const approve = (approved: boolean, backend = robot) =>
        backend.applyAction({
            id: crypto.randomUUID(),
            name: approved ? "approve" : "withdraw",
            parameters: { rule: "stale" },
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
        disable: admin.applyAction({ id: "disable", name: "remove", parameters: { account: "robot" } }),
    };
});

const setup = install("robot");
it.effect(
    "only approved definitions run and each temporal read uses the creator's own row policy",
    ({ expect }) =>
        Effect.gen(function* () {
            // The workflow owner cannot see these rows or run expire.
            // The approving user can, and owns the resulting subscription.
            const { plan, add, propose, approve, editor, expired, settle } = yield* install("publisher");
            expect(plan.nodes[0]?.subscriptions ?? []).toEqual([]);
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
        const { add, propose, approve, disable, app, expired, settle } = yield* setup;
        yield* propose;
        yield* approve(true);
        yield* add("active", 100);
        yield* add("revoked", 200);
        yield* TestClock.adjust(100);
        expect(yield* settle(1)).toEqual(["active"]);
        yield* TestClock.adjust(50);
        yield* disable;
        expect(yield* Effect.isFailure(app.get({ user: "robot" }))).toBe(true);
        yield* TestClock.adjust(500);
        yield* settle(2);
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
it.effect("changes made by a delivery do not prevent the rest of the batch from completing", ({ expect }) =>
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
            const definition = { ...expiry, actionType: "schedule" };
            yield* editor.applyAction({
                id: "defer",
                name: "propose",
                parameters: { id: "stale", definition },
            });
            yield* approve(true);
            yield* add("before", 100);
            yield* add("after", 200);
            const dashboard = yield* (yield* app.get({ user: "robot" })).openExport(workflowOntology);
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

it.effect(
    "an authorized live query and stored subscription follow the same grants and revocations",
    ({ expect }) =>
        Effect.gen(function* () {
            const { app, admin, add, editor, approve, settle } = yield* install("publisher");
            const { backend } = yield* app.get({ user: "robot" });
            const candidates = q.from({ c: "Candidate" }).select(({ c }) => ({ candidate: c.id }));
            const { document } = compileQuery({ candidates }, { ir: hiring });
            const live = backend.liveQuery?.(document);
            if (!live) throw new Error("Expected an owned query stream");
            const pull = yield* Stream.toPull(materializeQuery(live));
            yield* add("controlled", 1000, "editor");
            expect(yield* pull).toEqual([{ candidates: [] }]);
            yield* editor.applyAction({
                id: "prepare",
                name: "propose",
                parameters: {
                    id: "stale",
                    definition: onEnter(candidates, { actionType: "expire" }),
                },
            });
            yield* approve(true);
            yield* admin.applyAction({
                id: "grant",
                name: "grant",
                parameters: { id: "controlled", reviewer: "robot" },
            });
            expect(yield* pull).toEqual([{ candidates: [{ candidate: "controlled" }] }]);
            expect(yield* settle(1)).toEqual(["controlled"]);
            yield* admin.applyAction({ id: "revoke", name: "revoke", parameters: { access: "controlled" } });
            expect(yield* pull).toEqual([{ candidates: [] }]);
        }).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
);
