import { it } from "@effect/vitest";
import { workflowOntology } from "@party-stack/ontology-automations";
import { CurrentExecutionContext } from "@party-stack/ontology-backend/policy";
import { materializeQuery } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { makeReplica } from "@party-stack/ontology-replica";
import { module, owned, memory, schema as s } from "@party-stack/ontology-spec";
import { updateObject } from "@party-stack/ontology-spec/program";
import { and, eq, lte, now, queryBuilder, compileQuery, count } from "@party-stack/ontology-spec/query";
import { context, eq as is, field, literal, or, selectField, sub } from "@party-stack/ontology-spec/query/ir";
import { build } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform, RuntimePartition } from "@party-stack/runtime";
import { Effect, Stream } from "effect";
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
            returnType: s.workflowRun(),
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
const accounts = { resolvePrincipal: ({ user }: { user: string | number }) => Effect.succeed({ user }) };
const installed = { runAs: "robot" };
// The process alarm forks work. Advancing its clock makes it eligible but
// does not guarantee that the last storage transaction has committed.
const settled = <A, E, R>(read: Effect.Effect<A, E, R>, ready: (value: A) => boolean) =>
    Effect.gen(function* () {
        for (let n = 0; n < 100; n++) {
            const value = yield* read;
            if (ready(value)) return value;
            yield* TestClock.adjust(0);
        }
        return yield* read;
    });

it.effect("scheduling requires a stable owner and a trusted principal resolver", ({ expect }) =>
    Effect.gen(function* () {
        const host = yield* makeHost();
        expect(yield* Effect.isFailure(host.plan("tasks", graph))).toBe(true);
        expect(yield* Effect.isFailure(host.deploy("tasks", graph))).toBe(true);
        expect(yield* Effect.isFailure(host.current("tasks"))).toBe(true);
        expect(yield* Effect.isFailure(host.plan("tasks", graph, installed))).toBe(true);
        const configured = yield* makeHost(accounts);
        expect(yield* Effect.isFailure(configured.plan("tasks", graph, { runAs: "  " }))).toBe(true);
        expect(yield* Effect.isFailure(configured.plan("tasks", graph))).toBe(true);
        expect(
            yield* Effect.isFailure(
                configured.plan("tasks", build(owned(example, { storage: memory() })), installed)
            )
        ).toBe(true);
    }).pipe(Effect.provide(platform))
);

it.effect("time wakes an idle automation with its own authority and respects a rollout", ({ expect }) =>
    Effect.gen(function* () {
        const host = yield* makeHost(accounts);
        const plan = yield* host.plan("tasks", graph, installed);
        expect(plan.runAs).toBe("robot");
        expect(plan.nodes[0]?.automations).toEqual([{ name: "send", kind: "onEnter" }]);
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
        expect(yield* settled(rows(first), (xs) => xs.length > 0)).toEqual(["a"]);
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
            const host = yield* makeHost(accounts);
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
                ),
                installed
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
            const service = binding.get({ user: "robot" });
            const before = yield* (yield* service).workflows!;
            expect(
                (yield* settled(
                    before.backend.query(listed),
                    (result) => result.rows[0]?.value.status === "waiting"
                )).rows
            ).toMatchObject([{ value: { status: "waiting", requestedBy: "robot" } }]);
            yield* host.deploy("cases", build(module({ ontology })));
            yield* insert("three", "robot");
            yield* TestClock.adjust(501);
            const { backend } = yield* open;
            const after = yield* (yield* service).workflows!;
            expect(
                yield* settled(after.backend.query(listed), (r) => r.rows[0]?.value.status === "completed")
            ).toMatchObject({ rows: [{ value: { status: "completed", requestedBy: "robot" } }] });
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
        const host = yield* makeHost(accounts);
        const plan = yield* host.plan("manual", input, installed);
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
        expect(yield* settled(sent, (value) => value === true)).toBe(true);
        expect(yield* backend.applyAction(request)).toEqual(receipt);
    }).pipe(Effect.provide(platform))
);

const status = queryBuilder<typeof workflowOntology.Type>().from({ run: "WorkflowRun" });
const counts = compileQuery({
    byStatus: status
        .groupBy(({ run }) => ({ status: run.status }))
        .select(({ status }) => ({ status, total: count() })),
}).document;
const listed = objectSubset("WorkflowRun");
const delayed = build(
    module({
        ontology,
        actions: {
            schedule: {
                workflow: ({ invoke, sleep, parameters }) => {
                    sleep(100);
                    invoke("finish", parameters);
                },
            },
        },
    })
);
const add = (id: string) => ({
    id: "create-" + id,
    name: "add",
    parameters: { id, owner: "robot", at: Temporal.Instant.fromEpochMilliseconds(0), sent: false },
});
const schedule = (task: string) => ({ id: "run-" + task, name: "schedule", parameters: { task } });

it.effect("installation identity is separate from the caller, release and fresh claims", ({ expect }) =>
    Effect.gen(function* () {
        let current: string | undefined = "robot";
        const seen: string[] = [];
        const host = yield* makeHost({
            resolvePrincipal: ({ user, deployment }) =>
                Effect.map(CurrentExecutionContext, (ambient) => {
                    if (ambient) throw new Error("An invocation leaked into scheduled work.");
                    seen.push(deployment + ":" + String(user));
                    return current ? { user: current, secret: "only in the host" } : undefined;
                }),
        });
        const plan = yield* host.plan("accounts", delayed, installed);
        yield* host.deploy(plan);
        expect(yield* Effect.isFailure(host.deploy("accounts", delayed, { runAs: "other" }))).toBe(true);
        expect(yield* Effect.isFailure(host.plan("accounts", delayed, { runAs: "other" }))).toBe(true);
        expect(yield* host.deploy("accounts", delayed, installed)).toMatchObject({ changed: false });
        expect(yield* host.deploy("independent", delayed, { runAs: "other" })).toMatchObject({
            runAs: "other",
            release: plan.release,
        });
        const binding = yield* host.bind("accounts", ontology);
        const editor = yield* binding
            .get({ user: "editor" })
            .pipe(Effect.provideService(CurrentExecutionContext, { user: "editor" }));
        const guest = yield* binding.get({ user: "guest" });
        const robot = yield* binding.get({ user: "robot" });
        const dashboard = yield* editor.workflows!;
        const unrelated = yield* guest.workflows!;
        const service = yield* robot.workflows!;
        expect(dashboard.ir.objectTypes.map((type) => type.name)).toEqual(["WorkflowRun"]);
        expect(dashboard.ir.actionTypes).toEqual([]);
        expect(dashboard.ir.objectTypes[0]!.properties.map((field) => field.name).sort()).toEqual(
            workflowOntology.objectTypes[0]!.properties.map((field) => field.name).sort()
        );
        const privateId = "sensitive-ticket";
        yield* editor.backend.applyAction(add(privateId));
        const request = schedule(privateId);
        const receipt = yield* editor.backend.applyAction(request);
        const id = (receipt.result as { runId: string }).runId;
        expect((yield* dashboard.backend.query(listed)).rows).toMatchObject([
            { key: id, value: { id, requestedBy: "editor", runAs: "robot", action: "schedule", steps: 2 } },
        ]);
        expect((yield* unrelated.backend.query(listed)).rows).toEqual([]);
        expect((yield* service.backend.query(listed)).rows).toHaveLength(1);
        for (const view of [dashboard, service]) {
            expect(yield* Effect.isFailure(view.backend.query(objectSubset("WorkflowProgram")))).toBe(true);
            expect(
                yield* Effect.isFailure(
                    view.backend.applyAction({
                        id: "takeover",
                        name: "claim",
                        parameters: { id, version: 0 },
                    })
                )
            ).toBe(true);
            const run = (yield* view.backend.query(listed)).rows[0]!.value;
            expect(run).not.toHaveProperty("continuation");
            expect(run).not.toHaveProperty("input");
            expect(run).not.toHaveProperty("program");
        }
        yield* TestClock.adjust(99);
        const first = (yield* settled(
            dashboard.backend.query(listed),
            (r) => r.rows[0]?.value.status === "sleeping"
        )).rows[0]!.value;
        expect(first).toMatchObject({
            status: "sleeping",
            step: 0,
            attempts: 0,
            wakeAt: Temporal.Instant.fromEpochMilliseconds(100),
        });
        expect(yield* dashboard.backend.query(counts)).toEqual({
            byStatus: [{ status: "sleeping", total: 1 }],
        });
        expect(yield* unrelated.backend.query(counts)).toEqual({ byStatus: [] });
        expect(seen).toEqual([]);
        current = undefined;
        yield* TestClock.adjust(1);
        const entry = (yield* settled(
            dashboard.backend.query(listed),
            (r) => r.rows[0]?.value.status === "failed"
        )).rows[0]!.value;
        expect(entry).toMatchObject({ status: "failed", step: 1, attempts: 1, failure: "Forbidden" });
        expect(entry.finishedAt).toBeDefined();
        expect(entry.wakeAt).toBeUndefined();
        expect(JSON.stringify(entry)).not.toContain(privateId);
        expect(JSON.stringify(entry)).not.toContain("secret");
        expect((yield* editor.backend.query(objectSubset("Task"))).rows[0]?.value.sent).toBe(false);
        expect(yield* editor.backend.applyAction(request)).toEqual(receipt);
        expect(seen).toEqual(["accounts:robot"]);
        current = "editor";
        yield* editor.backend.applyAction({ ...request, id: "another" });
        yield* TestClock.adjust(101);
        yield* settled(dashboard.backend.query(listed), (r) =>
            r.rows.every((row) => row.value.status === "failed")
        );
        expect(yield* dashboard.backend.query(counts)).toEqual({
            byStatus: [{ status: "failed", total: 2 }],
        });
        expect((yield* unrelated.backend.query(listed)).rows).toEqual([]);
        expect(yield* Effect.isFailure(dashboard.backend.applyAction(request))).toBe(true);
        expect(yield* Effect.isFailure(dashboard.backend.query(objectSubset("Task")))).toBe(true);
        yield* host.deploy("accounts", build(module({ ontology })));
        expect(yield* Effect.isFailure(dashboard.backend.query(counts))).toBe(true);
        const reopened = yield* (yield* binding.get({ user: "editor" })).workflows!;
        expect(yield* reopened.backend.query(counts)).toEqual({ byStatus: [{ status: "failed", total: 2 }] });
    }).pipe(Effect.provide(platform))
);

it.effect(
    "a replica follows the execution ontology and exposes only public, committed results",
    ({ expect }) =>
        Effect.gen(function* () {
            const host = yield* makeHost(accounts);
            yield* host.deploy("support", delayed, installed);
            const binding = yield* host.bind("support", ontology);
            const view = yield* binding.get({ user: "editor" });
            const activity = yield* view.workflows!;
            const device = yield* makeReplica({
                definition: { kind: "static", ir: activity.ir },
                context: activity.context,
                backend: activity.backend,
            }).pipe(
                Effect.provide(MemoryRuntime.layer),
                Effect.provideService(RuntimePartition, { owner: "editor", namespace: "dashboard" })
            );
            const done = compileQuery({
                completed: status
                    .where(({ run }) => eq(run.status, "completed"))
                    .select(({ run }) => ({ id: run.id, status: run.status, action: run.action })),
            }).document;
            const pull = yield* Stream.toPull(
                materializeQuery(device.liveQuery(done, { readFrom: "committed" }))
            );
            expect(yield* pull).toEqual([{ completed: [] }]);
            yield* view.backend.applyAction(add("sensitive-value"));
            const receipt = yield* view.backend.applyAction(schedule("sensitive-value"));
            const id = (receipt.result as { runId: string }).runId;
            yield* TestClock.adjust(101);
            expect(yield* pull).toEqual([{ completed: [{ id, status: "completed", action: "schedule" }] }]);
            const row = (yield* activity.backend.query(listed)).rows[0]!.value;
            expect(row).toMatchObject({ action: "schedule", step: 2, attempts: 1, requestedBy: "editor" });
            expect(Object.keys(row).sort()).toEqual(
                [
                    "id",
                    "action",
                    "status",
                    "step",
                    "steps",
                    "attempts",
                    "requestedBy",
                    "runAs",
                    "createdAt",
                    "updatedAt",
                    "finishedAt",
                ].sort()
            );
            expect((yield* view.backend.query(objectSubset("Task"))).rows[0]?.value.sent).toBe(true);
        }).pipe(Effect.provide(platform))
);

it.effect(
    "a disabled account pauses initial observation without taking the application offline",
    ({ expect }) =>
        Effect.gen(function* () {
            let enabled = false;
            let checks = 0;
            const host = yield* makeHost({
                resolvePrincipal: ({ user }) =>
                    Effect.sync(() => {
                        checks++;
                        return enabled ? { user } : undefined;
                    }),
            });
            yield* host.deploy("paused", graph, installed);
            const bound = yield* host.bind("paused", ontology);
            const { backend } = yield* bound.get({ user: "editor" });
            yield* backend.applyAction(add("old"));
            expect(checks).toBe(1);
            enabled = true;
            yield* TestClock.adjust(60_000);
            // First failed check, then the successful baseline. The write
            // during the outage also schedules a follow-up after that commit.
            yield* settled(
                Effect.sync(() => checks),
                (n) => n >= 3
            );
            expect(checks).toBeGreaterThanOrEqual(3);
            yield* backend.applyAction(add("fresh"));
            const sent = Effect.map(backend.query(objectSubset("Task")), (r) =>
                r.rows.filter((row) => row.value.sent).map((row) => row.key)
            );
            expect(yield* settled(sent, (items) => !!items.length)).toEqual(["fresh"]);
        }).pipe(Effect.provide(platform))
);

it.effect("a cached view cannot dispatch under a previous grant after a wait", ({ expect }) =>
    Effect.gen(function* () {
        let enabled = true;
        let resolutions = 0;
        const host = yield* makeHost({
            resolvePrincipal: ({ user }) =>
                Effect.sync(() => {
                    resolutions++;
                    return enabled ? { user } : undefined;
                }),
        });
        yield* host.deploy("revocation", build(scheduled), installed);
        const editor = yield* (yield* host.bind("revocation", ontology)).get({ user: "editor" });
        const dashboard = yield* editor.workflows!;
        const item = add("sensitive");
        yield* editor.backend.applyAction({
            ...item,
            parameters: { ...item.parameters, at: Temporal.Instant.fromEpochMilliseconds(500) },
        });
        yield* editor.backend.applyAction(schedule("sensitive"));
        const runs = dashboard.backend.query(listed);
        expect((yield* settled(runs, (r) => r.rows[0]?.value.status === "waiting")).rows).toHaveLength(1);
        expect(resolutions).toBeGreaterThan(0);
        enabled = false;
        yield* TestClock.adjust(500);
        const first = (yield* settled(runs, (r) => r.rows[0]?.value.status === "failed")).rows[0]!.value;
        expect(first).toMatchObject({ status: "failed", failure: "Forbidden", attempts: 0 });
        expect((yield* editor.backend.query(objectSubset("Task"))).rows[0]?.value.sent).toBe(false);
    }).pipe(Effect.provide(platform))
);
