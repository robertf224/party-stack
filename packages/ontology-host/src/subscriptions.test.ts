import { it } from "@effect/vitest";
import { CurrentExecutionContext } from "@party-stack/ontology-backend/policy";
import { materializeQuery } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { makeReplica } from "@party-stack/ontology-replica";
import { onEnter } from "@party-stack/ontology-spec";
import { module, owned, memory, schema as s } from "@party-stack/ontology-spec";
import { updateObject, deleteObject, subscribe } from "@party-stack/ontology-spec/program";
import { and, eq, lte, now, queryBuilder, compileQuery, count } from "@party-stack/ontology-spec/query";
import {
    and as all,
    coalesce,
    ne,
    context,
    eq as is,
    field,
    literal,
    or,
    selectField,
    sub,
} from "@party-stack/ontology-spec/query/ir";
import { build } from "@party-stack/ontology-storage/module";
import { workflowOntology } from "@party-stack/ontology-subscriptions";
import { MemoryRuntime, Platform, RuntimePartition } from "@party-stack/runtime";
import { Effect, Stream } from "effect";
import { TestClock } from "effect/testing";
import { Temporal } from "temporal-polyfill";
import { makeHost } from "./index.js";

const fields = { id: s.string(), owner: s.string(), at: s.timestamp(), sent: s.boolean() };
const ontology = s.ontology({
    id: "timed",
    context: {
        type: s.struct({ user: s.string(), invitation: s.optional(s.string()) }),
    },
    objectTypes: {
        Automation: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), subscription: s.subscription() },
        }),
        Task: s.objectType({ primaryKey: "id", properties: fields }),
    },
    actionTypes: (scope) => ({
        register: s.actionType({
            parameters: { id: s.string(), definition: s.unknown() },
            program: ({ id, definition }) => [
                scope.createObject("Automation", { id, subscription: subscribe(definition) }),
            ],
        }),
        cancel: s.actionType({
            parameters: { item: scope.objectReference("Automation") },
            program: ({ item }) => [deleteObject(item)],
        }),
        add: s.actionType({
            parameters: fields,
            program: (input) => [scope.createObject("Task", input)],
        }),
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
                sub("registered", {
                    from: { source: { objectType: "Automation" }, binding: "a" },
                    where: is(context("user"), literal("robot")),
                    select: ["id", "subscription"].map((k) => selectField(k, field("a", k))),
                }),
                sub("tasks", {
                    from: { source: { objectType: "Task" }, binding: "t" },
                    where: or(
                        is(context("user"), literal("editor")),
                        or(
                            all(
                                is(field("t", "owner"), context("user")),
                                ne(coalesce(context("invitation"), literal("")), literal("hide"))
                            ),
                            is(context("invitation"), literal("all"))
                        )
                    ),
                    select: Object.keys(fields).map((k) => selectField(k, field("t", k))),
                }),
            ],
        },
        actions: [
            { actionType: "register", check: is(context("user"), literal("robot")) },
            { actionType: "cancel", check: is(context("user"), literal("robot")) },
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
    objects: {
        Automation: [{ id: "send", subscription: onEnter(due, { actionType: "finish" }) }],
    },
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
const installer = { user: "robot" };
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

it.effect(
    "a managed subscription requires an authenticated installer, but no external lookup for optional session fields",
    ({ expect }) =>
        Effect.gen(function* () {
            const host = yield* makeHost();
            expect(yield* Effect.isFailure(host.plan("tasks", graph))).toBe(true);
            expect(yield* Effect.isFailure(host.deploy("tasks", graph))).toBe(true);
            expect(yield* Effect.isFailure(host.current("tasks"))).toBe(true);
            expect((yield* host.plan("tasks", graph, installer)).installedBy).toBe("robot");
            const configured = yield* makeHost();
            expect(yield* Effect.isFailure(configured.plan("tasks", graph, { user: "  " }))).toBe(true);
            expect(yield* Effect.isFailure(configured.plan("tasks", graph))).toBe(true);
            expect(
                yield* Effect.isFailure(
                    configured.plan("tasks", build(owned(example, { storage: memory() })), installer)
                )
            ).toBe(true);
        }).pipe(Effect.provide(platform))
);

it.effect(
    "a session invitation stays on the request while the creator's own tasks continue to run",
    ({ expect }) =>
        Effect.gen(function* () {
            const host = yield* makeHost();
            yield* host.deploy("limited", build(module({ ontology })), installer);
            const binding = yield* host.bind("limited", ontology);
            const robot = yield* binding.get({ user: "robot", invitation: "all" });
            const editor = yield* binding.get({ user: "editor" });
            for (const owner of ["robot", "editor"]) {
                yield* editor.backend.applyAction({
                    id: "create-" + owner,
                    name: "add",
                    parameters: {
                        id: owner,
                        owner,
                        at: Temporal.Instant.fromEpochMilliseconds(100),
                        sent: false,
                    },
                });
            }
            const tasks = objectSubset("Task");
            expect((yield* robot.backend.query(tasks)).rows).toHaveLength(2);
            yield* robot.backend.applyAction({
                id: "session",
                name: "register",
                parameters: { id: "remind", definition: onEnter(due, { actionType: "finish" }) },
            });
            yield* TestClock.adjust(100);
            const sent = editor.backend
                .query(tasks)
                .pipe(Effect.map((r) => r.rows.filter((t) => t.value.sent).map((t) => t.key)));
            expect(yield* settled(sent, (rows) => rows.length > 0)).toEqual(["robot"]);
            yield* TestClock.adjust(60_000);
            expect(yield* sent).toEqual(["robot"]);
        }).pipe(Effect.provide(platform))
);

it.effect(
    "the baseline uses durable permissions even when a scoped session hides existing rows",
    ({ expect }) =>
        Effect.gen(function* () {
            const host = yield* makeHost();
            yield* host.deploy("scoped", build(module({ ontology })), installer);
            const binding = yield* host.bind("scoped", ontology);
            const limited = yield* binding.get({ user: "robot", invitation: "hide" });
            const editor = yield* binding.get({ user: "editor" });
            yield* editor.backend.applyAction(add("existing"));
            const tasks = objectSubset("Task");
            expect((yield* limited.backend.query(tasks)).rows).toHaveLength(0);
            yield* limited.backend.applyAction({
                id: "register",
                name: "register",
                parameters: { id: "sub", definition: onEnter(due, { actionType: "finish" }) },
            });
            yield* editor.backend.applyAction(add("later"));
            const sent = Effect.map(editor.backend.query(tasks), (r) =>
                r.rows.filter((t) => t.value.sent).map((t) => t.key)
            );
            expect(yield* settled(sent, (rows) => rows.includes("later"))).toEqual(["later"]);
            yield* TestClock.adjust(60000);
            expect(yield* sent).toEqual(["later"]);
        }).pipe(Effect.provide(platform))
);
it.effect("resolve once when registering and skip resolution for the retained receipt", ({ expect }) =>
    Effect.gen(function* () {
        let account: string | undefined;
        const seen: unknown[] = [];
        const host = yield* makeHost({
            resolvePrincipal: ({ user }) =>
                Effect.map(CurrentExecutionContext, (session) => {
                    seen.push({ user, session });
                    return account ? { user: account } : undefined;
                }),
        });
        yield* host.deploy("directory", build(module({ ontology })), installer);
        const { backend } = yield* (yield* host.bind("directory", ontology)).get({
            user: "robot",
            invitation: "all",
        });
        const register = backend.applyAction({
            id: "save",
            name: "register",
            parameters: { id: "listener", definition: onEnter(due, { actionType: "finish" }) },
        });
        // A missing account or one recycled under a different ID cannot establish a baseline.
        for (const user of [undefined, "editor"]) {
            account = user;
            expect(yield* Effect.isFailure(register)).toBe(true);
            expect((yield* backend.query(objectSubset("Automation"))).rows).toEqual([]);
        }
        account = "robot";
        const receipt = yield* register;
        expect(receipt.outcome).toBe("committed");
        account = undefined;
        expect((yield* register).operationId).toBe(receipt.operationId);
        expect((yield* backend.query(objectSubset("Automation"))).rows).toHaveLength(1);
        expect(seen).toEqual(Array(3).fill({ user: "robot", session: undefined }));
    }).pipe(Effect.provide(platform))
);
it.effect("required context needs an authoritative source outside the session", ({ expect }) =>
    Effect.gen(function* () {
        const contract = {
            ...ontology,
            context: {
                type: s.struct({ user: s.string(), region: s.string(), invitation: s.optional(s.string()) })
                    .ir,
            },
        };
        const graph = build(module({ ontology: contract }));
        const host = yield* makeHost();
        expect(yield* Effect.flip(host.plan("restricted", graph, installer))).toMatchObject({
            kind: "InvalidConfiguration",
        });
        const trusted = yield* makeHost({
            resolvePrincipal: ({ user }) => Effect.succeed({ user, region: "west" }),
        });
        expect((yield* trusted.plan("restricted", graph, installer)).installedBy).toBe("robot");
    }).pipe(Effect.provide(platform))
);

it.effect("time wakes an idle automation with its own authority and respects a rollout", ({ expect }) =>
    Effect.gen(function* () {
        const host = yield* makeHost();
        const plan = yield* host.plan("tasks", graph, installer);
        expect(plan.installedBy).toBe("robot");
        expect(plan.nodes[0]?.subscriptions).toEqual([
            { objectType: "Automation", key: "send", property: "subscription", kind: "onEnter" },
        ]);
        yield* host.deploy(plan, installer);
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
        yield* host.deploy("tasks", build(module({ ontology })), installer);
        yield* TestClock.adjust(150);
        const after = yield* binding.get({ user: "editor" });
        expect(yield* rows(after)).toEqual(["a"]);
    }).pipe(Effect.provide(platform))
);

it.effect(
    "the service finishes accepted work after removing the trigger and ignores new rows",
    ({ expect }) =>
        Effect.gen(function* () {
            const host = yield* makeHost();
            const selection = queryBuilder<typeof ontology.Type>()
                .from({ t: "Task" })
                .where(({ t }) => eq(t.sent, false))
                .select(({ t }) => ({ task: t.id }));
            yield* host.deploy(
                "cases",
                build(
                    module({
                        ...scheduled,
                        objects: {
                            Automation: [
                                {
                                    id: "process",
                                    subscription: onEnter(selection, { actionType: "schedule" }),
                                },
                            ],
                        },
                    })
                ),
                installer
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
            yield* host.deploy("cases", build(module({ ontology })), installer);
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
        expect((yield* unconfigured.plan("pending", input)).installedBy).toBeUndefined();
        const host = yield* makeHost();
        const plan = yield* host.plan("manual", input, installer);
        expect(plan.nodes[0]?.subscriptions).toBeUndefined();
        expect(plan.nodes[0]?.workflows).toEqual(["schedule"]);
        yield* host.deploy(plan, installer);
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
        const activity = yield* (yield* binding.get({ user: "editor" })).workflows!;
        const runs = activity.backend.query(listed);
        const blocked = yield* settled(runs, (r) => r.rows[0]?.value.status === "failed");
        // The editor can submit the program but cannot call finish. An
        // installer who can call finish must never elevate the editor.
        expect(blocked.rows[0]?.value).toMatchObject({ requestedBy: "editor", status: "failed" });
        expect(yield* sent).toBe(false);
        expect(yield* backend.applyAction(request)).toEqual(receipt);
        const robot = yield* binding.get({ user: "robot" });
        const allowed = yield* robot.backend.applyAction(request);
        expect(allowed.result).not.toEqual(receipt.result);
        yield* TestClock.adjust(1);
        expect(yield* settled(sent, (value) => value === true)).toBe(true);
        expect((yield* runs).rows).toHaveLength(1);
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
        const plan = yield* host.plan("accounts", delayed, installer);
        expect(yield* Effect.flip(host.deploy(plan))).toMatchObject({ kind: "Forbidden" });
        expect(yield* Effect.flip(host.deploy(plan, { user: "other" }))).toMatchObject({ kind: "Forbidden" });
        expect(yield* Effect.isFailure(host.current("accounts"))).toBe(true);
        yield* host.deploy(plan, installer);
        expect(yield* Effect.isFailure(host.deploy("accounts", delayed, { user: "other" }))).toBe(true);
        expect(yield* Effect.isFailure(host.plan("accounts", delayed, { user: "other" }))).toBe(true);
        expect(yield* host.deploy("accounts", delayed, installer)).toMatchObject({ changed: false });
        expect(yield* host.deploy("independent", delayed, { user: "other" })).toMatchObject({
            installedBy: "other",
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
            { key: id, value: { id, requestedBy: "editor", action: "schedule", steps: 2 } },
        ]);
        expect((yield* unrelated.backend.query(listed)).rows).toEqual([]);
        expect((yield* service.backend.query(listed)).rows).toEqual([]);
        for (const view of [dashboard]) {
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
        expect(seen).toEqual(["accounts:editor"]);
        current = "robot";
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
        yield* host.deploy("accounts", build(module({ ontology })), installer);
        expect(yield* Effect.isFailure(dashboard.backend.query(counts))).toBe(true);
        const reopened = yield* (yield* binding.get({ user: "editor" })).workflows!;
        expect(yield* reopened.backend.query(counts)).toEqual({ byStatus: [{ status: "failed", total: 2 }] });
    }).pipe(Effect.provide(platform))
);

it.effect(
    "a replica follows the execution ontology and exposes only public, committed results",
    ({ expect }) =>
        Effect.gen(function* () {
            const host = yield* makeHost();
            yield* host.deploy("support", delayed, installer);
            const binding = yield* host.bind("support", ontology);
            const editor = yield* binding.get({ user: "editor" });
            const view = yield* binding.get({ user: "robot" });
            const activity = yield* view.workflows!;
            const device = yield* makeReplica({
                definition: { kind: "static", ir: activity.ir },
                context: activity.context,
                backend: activity.backend,
            }).pipe(
                Effect.provide(MemoryRuntime.layer),
                Effect.provideService(RuntimePartition, { owner: "robot", namespace: "dashboard" })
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
            yield* editor.backend.applyAction(add("sensitive-value"));
            const receipt = yield* view.backend.applyAction(schedule("sensitive-value"));
            const id = (receipt.result as { runId: string }).runId;
            yield* TestClock.adjust(101);
            expect(yield* pull).toEqual([{ completed: [{ id, status: "completed", action: "schedule" }] }]);
            const row = (yield* activity.backend.query(listed)).rows[0]!.value;
            expect(row).toMatchObject({ action: "schedule", step: 2, attempts: 1, requestedBy: "robot" });
            expect(Object.keys(row).sort()).toEqual(
                [
                    "id",
                    "action",
                    "status",
                    "step",
                    "steps",
                    "attempts",
                    "requestedBy",
                    "createdAt",
                    "updatedAt",
                    "finishedAt",
                ].sort()
            );
            expect((yield* view.backend.query(objectSubset("Task"))).rows[0]?.value.sent).toBe(true);
        }).pipe(Effect.provide(platform))
);

it.effect("disabled installers cannot mint a subscription on first open", ({ expect }) =>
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
        yield* host.deploy("paused", graph, installer);
        const bound = yield* host.bind("paused", ontology);
        expect(yield* Effect.flip(bound.get({ user: "editor" }))).toMatchObject({ kind: "Forbidden" });
        expect(checks).toBe(1);
        enabled = true;
        const { backend } = yield* bound.get({ user: "editor" });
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
        yield* host.deploy("revocation", build(scheduled), installer);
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

it.effect(
    "a privileged first visitor cannot create managed objects for a less privileged installer",
    ({ expect }) =>
        Effect.gen(function* () {
            const host = yield* makeHost();
            // Only the robot may register a subscription. The editor can add
            // tasks but cannot use its deployment to borrow the first visitor.
            yield* host.deploy("borrow", graph, { user: "editor" });
            const binding = yield* host.bind("borrow", ontology);
            expect(yield* Effect.flip(binding.get({ user: "robot" }))).toMatchObject({ kind: "NotFound" });
            expect(yield* Effect.flip(host.deploy("borrow", build(module({ ontology }))))).toMatchObject({
                kind: "Forbidden",
            });
            yield* host.deploy("borrow", build(module({ ontology })), { user: "editor" });
            const current = yield* binding.get({ user: "robot" });
            expect((yield* current.backend.query(objectSubset("Automation"))).rows).toEqual([]);
        }).pipe(Effect.provide(platform))
);
