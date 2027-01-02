import { it } from "@effect/vitest";
import { readObjects, queryData } from "@party-stack/ontology-backend";
import { CurrentExecutionContext, CurrentUser } from "@party-stack/ontology-backend/policy";
import {
    liveQuery,
    materializeQuery,
    objectDocument,
    type LiveQueryBatch,
} from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { makeReplica } from "@party-stack/ontology-replica";
import {
    egressAuthority,
    compose,
    getObject,
    proxy,
    onEnter,
    egress,
    provide,
    moduleReference,
    type OntologyReference,
} from "@party-stack/ontology-spec";
import { implementOntology, owned, memory, schema as s } from "@party-stack/ontology-spec";
import {
    deriveEgress,
    updateObject,
    deleteObject,
    instantiate,
    subscribe,
} from "@party-stack/ontology-spec/program";
import { and, eq, lte, now, queryBuilder, compileQuery, count } from "@party-stack/ontology-spec/query";
import {
    and as all,
    coalesce,
    ne,
    context,
    user,
    eq as is,
    field,
    literal,
    or,
    selectField,
    sub,
} from "@party-stack/ontology-spec/query/ir";
import { build, moduleSignature } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform, RuntimePartition } from "@party-stack/runtime";
import { workflowActivity, workflow, workflowOntology, workflowRun } from "@party-stack/workflows";
import { Effect, Scope, Stream } from "effect";
import { TestClock } from "effect/testing";
import { Temporal } from "temporal-polyfill";
import { authenticatedHost, session } from "./installation.fixture.js";
import { functionProvider } from "./index.js";
import { makeDeployments, makeHost } from "./index.js";

const fields = { id: s.string(), owner: s.string(), at: s.timestamp(), sent: s.boolean() };
const ontology = s.ontology({
    id: "timed",
    user: s.string(),
    context: {
        type: s.struct({ invitation: s.optional(s.string()) }),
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
            parameters: { id: s.string(), definition: s.subscriptionDefinition() },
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
            returnType: workflowRun(),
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
                    where: is(user(), literal("robot")),
                    select: ["id", "subscription"].map((k) => selectField(k, field("a", k))),
                }),
                sub("tasks", {
                    from: { source: { objectType: "Task" }, binding: "t" },
                    where: or(
                        is(user(), literal("editor")),
                        or(
                            all(
                                is(field("t", "owner"), user()),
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
            { actionType: "register", check: is(user(), literal("robot")) },
            { actionType: "cancel", check: is(user(), literal("robot")) },
            { actionType: "add", check: is(user(), literal("editor")) },
            {
                actionType: "schedule",
                check: or(is(user(), literal("editor")), is(user(), literal("robot"))),
            },
            { actionType: "finish", check: is(user(), literal("robot")) },
        ],
    },
});
const due = queryBuilder<typeof ontology.Type>()
    .from({ t: "Task" })
    .where(({ t }) => and(eq(t.sent, false), lte(t.at, now())))
    .select(({ t }) => ({ task: t.id }));
const example = implementOntology(ontology, {
    objects: {
        Automation: [{ id: "send", subscription: onEnter(due, { actionType: "finish" }) }],
    },
});
const graph = build(example);
const scheduled = implementOntology(ontology, {
    actionTypes: {
        schedule: workflow(({ parameters, waitFor, applyAction, query }) => {
            waitFor(
                query
                    .from({ t: "Task" })
                    .where(({ t }) => and(eq(t.id, parameters.task), lte(t.at, now())))
                    .select(({ t }) => ({ id: t.id }))
            );
            applyAction("finish", parameters);
        }),
    },
});
const platform = Platform.layer(MemoryRuntime.layer);
const installer = session("robot");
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
            const host = yield* authenticatedHost();
            expect(yield* Effect.isFailure(host.plan("tasks", graph))).toBe(true);
            expect(yield* Effect.isFailure(host.deploy("tasks", graph))).toBe(true);
            expect(yield* Effect.isFailure(host.current("tasks"))).toBe(true);
            expect((yield* host.plan("tasks", graph, installer)).installedBy).toBe("robot");
            const configured = yield* authenticatedHost();
            expect(yield* Effect.isFailure(configured.plan("tasks", graph, session("  ")))).toBe(true);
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
            const host = yield* authenticatedHost();
            yield* host.deploy("limited", build(implementOntology(ontology)), installer);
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
            expect((yield* readObjects(robot.backend, tasks)).rows).toHaveLength(2);
            yield* robot.backend.applyAction({
                id: "session",
                name: "register",
                parameters: { id: "remind", definition: onEnter(due, { actionType: "finish" }) },
            });
            yield* TestClock.adjust(100);
            const sent = readObjects(editor.backend, tasks).pipe(
                Effect.map((r) => r.rows.filter((t) => t.value.sent).map((t) => t.key))
            );
            expect(yield* settled(sent, (rows) => rows.length > 0)).toEqual(["robot"]);
            yield* TestClock.adjust(60_000);
            expect(yield* sent).toEqual(["robot"]);
        }).pipe(Effect.provide(platform))
);

it.effect(
    "installed automations use their creator's policy and stop at the consumer's generation",
    ({ expect }) =>
        Effect.gen(function* () {
            const timers = moduleSignature({ exports: { timers: ontology } });
            const app = s.ontology({
                id: "team",
                user: s.string(),
                objectTypes: {
                    Team: s.objectType({
                        primaryKey: "id",
                        properties: { id: s.string(), tasks: s.ontologyReference(ontology) },
                    }),
                },
                actionTypes: ({ createObject }) => ({
                    create: s.actionType({
                        parameters: { id: s.string(), source: moduleReference(timers) },
                        program: ({ id, source }) => [
                            createObject("Team", { id, tasks: instantiate(source).timers }),
                        ],
                    }),
                }),
            });
            const team = (version: string) =>
                build(provide(implementOntology(app, { version }), { timed: timers }));
            const runtime = yield* Platform;
            const deployments = makeDeployments(
                (yield* runtime.acquire({ namespace: "host", owner: "deployments" })).tables
            );
            const host = yield* authenticatedHost({ deployments });
            const owner = session("owner");
            const approval = { ...owner, for: { deployment: "team" } };
            yield* host.deploy("team", team("1.0.0"), owner);
            // Managed rows would install a subscription under the installer.
            expect((yield* Effect.flip(host.plan("tasks", graph, approval))).kind).toBe(
                "InvalidConfiguration"
            );
            const installed = yield* host.deploy("tasks", build(scheduled), approval);
            const { name, generation, release } = installed;
            const root = yield* host.bind("team", app);
            const editor = yield* root.get({ user: "editor" });
            yield* editor.backend.applyAction({
                id: "one",
                name: "create",
                parameters: { id: "team", source: { name, release, generation } },
            });
            const { rows } = yield* queryData(
                editor.backend,
                objectDocument(objectSubset("Team"), ["tasks"])
            );
            const [{ tasks }] = rows as [{ tasks: OntologyReference }];
            const view = yield* editor.open(tasks);
            expect(yield* Effect.isFailure(view.openExport(workflowOntology))).toBe(true);
            const robot = yield* (yield* root.get({ user: "robot" })).open(tasks);
            yield* robot.backend.applyAction({
                id: "register",
                name: "register",
                parameters: { id: "notify", definition: onEnter(due, { actionType: "finish" }) },
            });
            for (const user of ["robot", "editor"])
                yield* view.backend.applyAction({
                    id: user,
                    name: "add",
                    parameters: {
                        id: user,
                        owner: user,
                        at: Temporal.Instant.fromEpochMilliseconds(100),
                        sent: false,
                    },
                });
            yield* TestClock.adjust(100);
            const sent = Effect.map(readObjects(view.backend, objectSubset("Task")), (r) =>
                r.rows.filter((t) => t.value.sent).map((t) => t.key)
            );
            expect(yield* settled(sent, (rows) => rows.length > 0)).toEqual(["robot"]);
            yield* host.deploy("team", team("1.0.1"), owner);
            expect(yield* Effect.isFailure(deployments.check(installed))).toBe(true);
            expect(yield* Effect.isFailure(sent)).toBe(true);
        }).pipe(
            Effect.provide(
                Platform.layer(MemoryRuntime.layer, {
                    executor: {
                        inspect: () => Effect.die("unexpected inspection"),
                        invoke: () => Effect.die("unexpected invocation"),
                        stream: () => Stream.die("unexpected stream"),
                    },
                })
            )
        )
);

it.effect(
    "the baseline uses durable permissions even when a scoped session hides existing rows",
    ({ expect }) =>
        Effect.gen(function* () {
            const host = yield* authenticatedHost();
            yield* host.deploy("scoped", build(implementOntology(ontology)), installer);
            const binding = yield* host.bind("scoped", ontology);
            const limited = yield* binding.get({ user: "robot", invitation: "hide" });
            const editor = yield* binding.get({ user: "editor" });
            yield* editor.backend.applyAction(add("existing"));
            const tasks = objectSubset("Task");
            expect((yield* readObjects(limited.backend, tasks)).rows).toHaveLength(0);
            yield* limited.backend.applyAction({
                id: "register",
                name: "register",
                parameters: { id: "sub", definition: onEnter(due, { actionType: "finish" }) },
            });
            yield* editor.backend.applyAction(add("later"));
            const sent = Effect.map(readObjects(editor.backend, tasks), (r) =>
                r.rows.filter((t) => t.value.sent).map((t) => t.key)
            );
            expect(yield* settled(sent, (rows) => rows.includes("later"))).toEqual(["later"]);
            yield* TestClock.adjust(60000);
            expect(yield* sent).toEqual(["later"]);
        }).pipe(Effect.provide(platform))
);
it.effect(
    "registration binds the verified user once and replays a retained receipt without new work",
    ({ expect }) =>
        Effect.gen(function* () {
            const host = yield* authenticatedHost();
            yield* host.deploy("directory", build(implementOntology(ontology)), installer);
            const binding = yield* host.bind("directory", ontology);
            const { backend } = yield* binding.get({ user: "robot", invitation: "all" });
            const request = {
                id: "save",
                name: "register",
                parameters: { id: "listener", definition: onEnter(due, { actionType: "finish" }) },
            };
            const guest = yield* binding.get({ user: "editor" });
            expect(yield* Effect.isFailure(guest.backend.applyAction(request))).toBe(true);
            const receipt = yield* backend.applyAction(request);
            expect(receipt.outcome).toBe("committed");
            expect((yield* backend.applyAction(request)).operationId).toBe(receipt.operationId);
            expect((yield* readObjects(backend, objectSubset("Automation"))).rows).toHaveLength(1);
        }).pipe(Effect.provide(platform))
);
it.effect("durable work cannot require inputs from a live session", ({ expect }) =>
    Effect.gen(function* () {
        const contract = {
            ...ontology,
            context: {
                type: s.struct({ region: s.string(), invitation: s.optional(s.string()) }).ir,
            },
        };
        const graph = build(implementOntology(contract));
        const host = yield* authenticatedHost();
        expect(yield* Effect.flip(host.plan("restricted", graph, installer))).toMatchObject({
            kind: "InvalidConfiguration",
        });
        expect(yield* Effect.isFailure(host.deploy("restricted", graph, installer))).toBe(true);
    }).pipe(Effect.provide(platform))
);

it.effect("time wakes an idle automation with its own authority and respects a rollout", ({ expect }) =>
    Effect.gen(function* () {
        const host = yield* authenticatedHost();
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
            readObjects(view.backend, objectSubset("Task")).pipe(
                Effect.map((r) => r.rows.filter((t) => t.value.sent).map((t) => t.key))
            );
        yield* TestClock.adjust(99);
        expect(yield* rows(first)).toEqual([]);
        yield* TestClock.adjust(1);
        expect(yield* settled(rows(first), (xs) => xs.length > 0)).toEqual(["a"]);
        yield* host.deploy("tasks", build(implementOntology(ontology)), installer);
        yield* TestClock.adjust(150);
        const after = yield* binding.get({ user: "editor" });
        expect(yield* rows(after)).toEqual(["a"]);
    }).pipe(Effect.provide(platform))
);

it.effect(
    "the service finishes accepted work after removing the trigger and ignores new rows",
    ({ expect }) =>
        Effect.gen(function* () {
            const host = yield* authenticatedHost();
            const selection = queryBuilder<typeof ontology.Type>()
                .from({ t: "Task" })
                .where(({ t }) => eq(t.sent, false))
                .select(({ t }) => ({ task: t.id }));
            yield* host.deploy(
                "cases",
                build(
                    implementOntology(scheduled.ontology, {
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
            const before = yield* (yield* service).openExport(workflowOntology);
            expect(
                (yield* settled(
                    readObjects(before.backend, listed),
                    (result) => result.rows[0]?.value.status === "waiting"
                )).rows
            ).toMatchObject([{ value: { status: "waiting", requestedBy: "robot" } }]);
            yield* host.deploy("cases", build(implementOntology(ontology)), installer);
            yield* insert("three", "robot");
            yield* TestClock.adjust(501);
            const { backend } = yield* open;
            const after = yield* (yield* service).openExport(workflowOntology);
            expect(
                yield* settled(
                    readObjects(after.backend, listed),
                    (r) => r.rows[0]?.value.status === "completed"
                )
            ).toMatchObject({ rows: [{ value: { status: "completed", requestedBy: "robot" } }] });
            expect(
                (yield* readObjects(backend, objectSubset("Task"))).rows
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
        const host = yield* authenticatedHost();
        const plan = yield* host.plan("manual", input, installer);
        expect(plan.nodes[0]?.subscriptions).toBeUndefined();
        expect(plan.nodes[0]?.actionTypes?.schedule?.kind).toBe("private");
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
        const sent = readObjects(backend, objectSubset("Task")).pipe(
            Effect.map((r) => r.rows[0]?.value.sent)
        );
        yield* TestClock.adjust(499);
        expect(yield* sent).toBe(false);
        yield* TestClock.adjust(1);
        const activity = yield* (yield* binding.get({ user: "editor" })).openExport(workflowOntology);
        const runs = readObjects(activity.backend, listed);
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
    implementOntology(ontology, {
        actionTypes: {
            schedule: workflow(({ applyAction, sleep, parameters }) => {
                sleep(100);
                applyAction("finish", parameters);
            }),
        },
    })
);
const add = (id: string) => ({
    id: "create-" + id,
    name: "add",
    parameters: { id, owner: "robot", at: Temporal.Instant.fromEpochMilliseconds(0), sent: false },
});
const schedule = (task: string) => ({ id: "run-" + task, name: "schedule", parameters: { task } });

it.effect("installation identity cannot replace the caller who submitted the action", ({ expect }) =>
    Effect.gen(function* () {
        const host = yield* authenticatedHost();
        const plan = yield* host.plan("accounts", delayed, installer);
        expect(yield* Effect.flip(host.deploy(plan))).toMatchObject({ kind: "Unauthenticated" });
        expect(yield* Effect.flip(host.deploy(plan, session("other")))).toMatchObject({ kind: "Forbidden" });
        expect(yield* Effect.isFailure(host.current("accounts"))).toBe(true);
        yield* host.deploy(plan, installer);
        expect(yield* Effect.isFailure(host.deploy("accounts", delayed, session("other")))).toBe(true);
        expect(yield* Effect.isFailure(host.plan("accounts", delayed, session("other")))).toBe(true);
        expect(yield* host.deploy("accounts", delayed, installer)).toMatchObject({ changed: false });
        expect(yield* host.deploy("independent", delayed, session("other"))).toMatchObject({
            installedBy: "other",
            release: plan.release,
        });
        const binding = yield* host.bind("accounts", ontology);
        const editor = yield* binding
            .get({ user: "editor" })
            .pipe(Effect.provideService(CurrentExecutionContext, { user: "editor" }));
        const guest = yield* binding.get({ user: "guest" });
        const robot = yield* binding.get({ user: "robot" });
        const dashboard = yield* editor.openExport(workflowOntology);
        const limited = yield* editor.projected({ objectTypes: ["Task"] });
        expect(yield* Effect.flip(limited.openExport(workflowOntology))).toMatchObject({ kind: "NotFound" });
        expect(yield* Effect.flip(dashboard.openExport(workflowOntology))).toMatchObject({
            kind: "NotFound",
        });
        expect(
            yield* Effect.flip(
                editor.openExport({
                    ...workflowOntology,
                    objectTypes: [...workflowOntology.objectTypes, ...ontology.objectTypes],
                })
            )
        ).toMatchObject({ kind: "NotFound" });
        const unrelated = yield* guest.openExport(workflowOntology);
        const service = yield* robot.openExport(workflowOntology);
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
        expect((yield* readObjects(dashboard.backend, listed)).rows).toMatchObject([
            { key: id, value: { id, requestedBy: "editor", action: "schedule", steps: 2 } },
        ]);
        expect((yield* readObjects(unrelated.backend, listed)).rows).toEqual([]);
        expect((yield* readObjects(service.backend, listed)).rows).toEqual([]);
        for (const view of [dashboard]) {
            expect(yield* Effect.isFailure(readObjects(view.backend, objectSubset("WorkflowProgram")))).toBe(
                true
            );
            expect(
                yield* Effect.isFailure(
                    view.backend.applyAction({
                        id: "takeover",
                        name: "claim",
                        parameters: { id, version: 0 },
                    })
                )
            ).toBe(true);
            const run = (yield* readObjects(view.backend, listed)).rows[0]!.value;
            expect(run).not.toHaveProperty("continuation");
            expect(run).not.toHaveProperty("input");
            expect(run).not.toHaveProperty("program");
        }
        yield* TestClock.adjust(99);
        const first = (yield* settled(
            readObjects(dashboard.backend, listed),
            (r) => r.rows[0]?.value.status === "sleeping"
        )).rows[0]!.value;
        expect(first).toMatchObject({
            status: "sleeping",
            step: 0,
            attempts: 0,
            wakeAt: Temporal.Instant.fromEpochMilliseconds(100),
        });
        expect(yield* queryData(dashboard.backend, counts)).toEqual({
            byStatus: [{ status: "sleeping", total: 1 }],
        });
        expect(yield* queryData(unrelated.backend, counts)).toEqual({ byStatus: [] });
        yield* TestClock.adjust(1);
        const entry = (yield* settled(
            readObjects(dashboard.backend, listed),
            (r) => r.rows[0]?.value.status === "failed"
        )).rows[0]!.value;
        expect(entry).toMatchObject({ status: "failed", step: 1, attempts: 1, failure: "NotFound" });
        expect(entry.finishedAt).toBeDefined();
        expect(entry.wakeAt).toBeUndefined();
        expect(JSON.stringify(entry)).not.toContain(privateId);
        expect(JSON.stringify(entry)).not.toContain("secret");
        expect((yield* readObjects(editor.backend, objectSubset("Task"))).rows[0]?.value.sent).toBe(false);
        expect(yield* editor.backend.applyAction(request)).toEqual(receipt);
        yield* editor.backend.applyAction({ ...request, id: "another" });
        yield* TestClock.adjust(101);
        yield* settled(readObjects(dashboard.backend, listed), (r) =>
            r.rows.every((row) => row.value.status === "failed")
        );
        expect(yield* queryData(dashboard.backend, counts)).toEqual({
            byStatus: [{ status: "failed", total: 2 }],
        });
        expect((yield* readObjects(unrelated.backend, listed)).rows).toEqual([]);
        expect(yield* Effect.isFailure(dashboard.backend.applyAction(request))).toBe(true);
        expect(yield* Effect.isFailure(readObjects(dashboard.backend, objectSubset("Task")))).toBe(true);
        yield* host.deploy("accounts", build(implementOntology(ontology)), installer);
        expect(yield* Effect.isFailure(queryData(dashboard.backend, counts))).toBe(true);
        const reopened = yield* (yield* binding.get({ user: "editor" })).openExport(workflowOntology);
        expect(yield* queryData(reopened.backend, counts)).toEqual({
            byStatus: [{ status: "failed", total: 2 }],
        });
    }).pipe(Effect.provide(platform))
);

it.effect(
    "a replica follows the execution ontology and exposes only public, committed results",
    ({ expect }) =>
        Effect.gen(function* () {
            const host = yield* authenticatedHost();
            yield* host.deploy("support", delayed, installer);
            const binding = yield* host.bind("support", ontology);
            const editor = yield* binding.get({ user: "editor" });
            const view = yield* binding.get({ user: "robot" });
            const activity = yield* view.openExport(workflowOntology);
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
            const row = (yield* readObjects(activity.backend, listed)).rows[0]!.value;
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
            expect((yield* readObjects(view.backend, objectSubset("Task"))).rows[0]?.value.sent).toBe(true);
        }).pipe(Effect.provide(platform))
);

it.effect(
    "a privileged first visitor cannot create managed objects for a less privileged installer",
    ({ expect }) =>
        Effect.gen(function* () {
            const host = yield* authenticatedHost();
            // Only the robot may register a subscription. The editor can add
            // tasks but cannot use its deployment to borrow the first visitor.
            yield* host.deploy("borrow", graph, session("editor"));
            const binding = yield* host.bind("borrow", ontology);
            expect(yield* Effect.flip(binding.get({ user: "robot" }))).toMatchObject({ kind: "NotFound" });
            expect(
                yield* Effect.flip(host.deploy("borrow", build(implementOntology(ontology))))
            ).toMatchObject({
                kind: "Unauthenticated",
            });
            yield* host.deploy("borrow", build(implementOntology(ontology)), session("editor"));
            const current = yield* binding.get({ user: "robot" });
            expect((yield* readObjects(current.backend, objectSubset("Automation"))).rows).toEqual([]);
        }).pipe(Effect.provide(platform))
);

it.effect(
    "a packaged workflow calls functions and applies results under the submitting user's current policy",
    ({ expect }) =>
        Effect.gen(function* () {
            const jobs = s.ontology({
                id: "shipping",
                user: s.string(),
                objectTypes: {
                    Shipment: s.objectType({
                        primaryKey: "id",
                        properties: { id: s.string(), label: s.string() },
                    }),
                },
                functions: {
                    label: s.functionSignature({ parameters: { id: s.string() }, returnType: s.string() }),
                },
                actionTypes: ({ createObject }) => ({
                    print: s.actionType({ parameters: { id: s.string() }, returnType: workflowRun() }),
                    save: s.actionType({
                        parameters: { id: s.string(), label: s.string() },
                        program: (params) => [createObject("Shipment", params)],
                    }),
                }),
                policy: {
                    objects: {
                        select: [
                            sub("shipments", {
                                from: { source: { objectType: "Shipment" }, binding: "s" },
                                select: ["id", "label"].map((k) => selectField(k, field("s", k))),
                            }),
                        ],
                    },
                    functions: [{ function: "label", check: is(user(), literal("alice")) }],
                    actions: ["print", "save"].map((actionType) => ({ actionType, check: literal(true) })),
                },
            });
            const graph = build(
                implementOntology(jobs, {
                    functions: { label: { external: "printer", version: "one" } },
                    actionTypes: {
                        print: workflow(({ parameters, call, applyAction }) => {
                            const label = call("label", parameters);
                            applyAction("save", { id: parameters.id, label });
                        }),
                    },
                })
            );
            const calls: unknown[] = [];
            const host = yield* authenticatedHost({
                providers: [
                    functionProvider("printer", {
                        version: "one",
                        run: (_tx, params) =>
                            Effect.gen(function* () {
                                const context = yield* CurrentExecutionContext;
                                calls.push({ user: yield* CurrentUser, context, id: params.id });
                                return "printed";
                            }),
                    }),
                ],
            });
            yield* host.deploy("shipping", graph, installer);
            const binding = yield* host.bind("shipping", jobs);
            for (const user of ["alice", "bob"]) {
                const viewer = yield* binding.get({ user });
                const dashboard = yield* viewer.openExport(workflowOntology);
                yield* viewer.backend.applyAction({ name: "print", id: "same", parameters: { id: user } });
                const state = yield* settled(readObjects(dashboard.backend, listed), (r) =>
                    r.rows.some((row) => ["failed", "completed"].includes(String(row.value.status)))
                );
                expect(state.rows).toMatchObject([
                    { value: { status: user === "alice" ? "completed" : "failed" } },
                ]);
            }
            expect(calls).toEqual([{ user: "alice", context: { user: "alice" }, id: "alice" }]);
            const viewer = yield* binding.get({ user: "alice" });
            expect((yield* readObjects(viewer.backend, objectSubset("Shipment"))).rows).toMatchObject([
                { value: { id: "alice", label: "printed" } },
            ]);
        }).pipe(Effect.scoped, Effect.provide(platform))
);

const shipmentFields = { id: s.string(), account: s.egressReference("contacts") };
const shipping = s.ontology({
    id: "shipping",
    user: s.string(),
    context: { type: s.struct({ invitation: s.optional(s.string()) }) },
    objectTypes: {
        Source: s.objectType({ primaryKey: "id", properties: shipmentFields }),
    },
    actionTypes: (scope) => ({
        add: s.actionType({
            parameters: { id: s.string() },
            program: ({ id }) => [scope.createObject("Source", { id, account: deriveEgress("contacts") })],
        }),
        revoke: s.actionType({
            parameters: { source: scope.objectReference("Source") },
            program: ({ source }) => [deleteObject(source)],
        }),
        send: s.actionType({ parameters: {}, returnType: workflowRun() }),
    }),
    functions: {
        deliver: s.functionSignature({ parameters: {}, returnType: s.string() }),
        inspect: s.functionSignature({ parameters: {}, returnType: s.string() }),
    },
    policy: {
        objects: {
            select: [
                sub("sources", {
                    from: { source: { objectType: "Source" }, binding: "s" },
                    where: is(field("s", "id"), user()),
                    select: ["id", "account"].map((k) => selectField(k, field("s", k))),
                }),
            ],
        },
        actions: ["add", "send", "revoke"].map((actionType) => ({ actionType, check: literal(true) })),
        functions: [{ function: "deliver", check: literal(true) }],
    },
});
const shippingGraph = (
    target = "https://delivery.example",
    debug = "https://delivery.example",
    pathPrefix = "/"
) => build(shippingApp(egress(target, { pathPrefix }), debug));
const shippingApp = (
    api: import("@party-stack/ontology-spec").EgressInput,
    debug = "https://delivery.example"
) =>
    provide(
        provide(
            implementOntology(shipping, {
                functions: {
                    deliver: {
                        imports: { api: s.egressReference() },
                        run: { javascript: "deliver" },
                    },
                    inspect: { imports: { debug: s.egressReference() }, run: { javascript: "inspect" } },
                },
                actionTypes: {
                    send: workflow(({ sleep, call }) => {
                        sleep(100);
                        call("deliver", {});
                    }),
                },
            }),
            { api, debug: egress(debug) }
        ),
        { contacts: egressAuthority("https://contacts.example") }
    );
const shippingHandlers = provide(
    implementOntology(shipping, {
        functions: {
            inspect: {
                imports: { debug: s.egressReference() },
                run: () => Effect.succeed("debug"),
            },
            deliver: {
                imports: { api: s.egressReference() },
                run: (_, { effect, env }) =>
                    Effect.gen(function* () {
                        const api = yield* effect.egress.open(env.api);
                        yield* api.fetch("/check");
                        const [row] = yield* effect.query(
                            queryBuilder<typeof shipping.Type>().from({ src: "Source" })
                        );
                        if (!row) return "revoked";
                        const selected = yield* effect.egress.open(row.account);
                        yield* selected.fetch("/use");
                        return "sent";
                    }),
            },
        },
    }),
    { debug: egress("https://delivery.example"), api: egress("https://delivery.example") }
);
it.effect.each(["granted", "revoked", "redeployed", "restricted", "unrelated"] as const)(
    "a waking function restores the creator's grants without borrowing a visitor's session (%s)",
    (mode, { expect }) =>
        Effect.gen(function* () {
            const calls: unknown[] = [];
            const host = yield* makeHost({
                loadJavaScript: () =>
                    Effect.succeed({
                        inspect: shippingHandlers.functions.inspect.run,
                        deliver: shippingHandlers.functions.deliver.run,
                    }),
            }).pipe(
                Effect.updateService(Platform, (p) => ({
                    ...p,
                    egress: {
                        version: "v1",
                        allow: [
                            "https://delivery.example",
                            "https://elsewhere.example",
                            egressAuthority("https://contacts.example"),
                        ],
                        fetch: (req: Request) =>
                            Effect.gen(function* () {
                                calls.push([req.url, yield* CurrentUser]);
                                return new Response("OK");
                            }),
                    },
                }))
            );
            yield* host.deploy("shipping", shippingGraph());
            const binding = yield* host.bind("shipping", shipping);
            yield* binding.get({ user: "visitor", invitation: "private" });
            yield* Effect.scoped(
                Effect.gen(function* () {
                    const a = yield* binding.get({ user: "alice", invitation: "one-time" });
                    yield* a.backend.applyAction({
                        id: "new",
                        name: "add",
                        parameters: { id: "alice" },
                    });
                    yield* a.backend.applyAction({ id: "print", name: "send", parameters: {} });
                    const runs = readObjects((yield* a.openExport(workflowOntology)).backend, listed);
                    expect(
                        (yield* settled(runs, (r) => r.rows[0]?.value.status === "sleeping")).rows[0]?.value
                            .status
                    ).toBe("sleeping");
                    if (mode === "revoked")
                        yield* a.backend.applyAction({
                            id: "remove",
                            name: "revoke",
                            parameters: { source: "alice" },
                        });
                })
            );
            if (mode === "redeployed")
                yield* host.deploy("shipping", shippingGraph("https://elsewhere.example"));
            if (mode === "restricted")
                yield* host.deploy(
                    "shipping",
                    shippingGraph("https://delivery.example", "https://delivery.example", "/restricted/")
                );
            if (mode === "unrelated")
                yield* host.deploy(
                    "shipping",
                    shippingGraph("https://delivery.example", "https://elsewhere.example")
                );
            yield* binding.get({ user: "bob", invitation: "new" });
            yield* TestClock.adjust(100);
            const runs = readObjects(
                (yield* (yield* binding.get({ user: "alice" })).openExport(workflowOntology)).backend,
                listed
            );
            const state = yield* settled(runs, (r) =>
                ["failed", "completed", "uncertain"].includes(String(r.rows[0]?.value.status))
            );
            if (mode === "redeployed" || mode === "restricted") {
                expect(calls).toEqual([]);
                expect(state.rows[0]?.value).toMatchObject({ status: "failed", failure: "ContractChanged" });
            } else {
                expect(state.rows[0]?.value).toMatchObject({ status: "completed" });
                expect(calls).toEqual([
                    ["https://delivery.example/check", "alice"],
                    ...(mode !== "revoked" ? [["https://contacts.example/use", "alice"]] : []),
                ]);
            }
        }).pipe(Effect.scoped, Effect.provide(platform))
);

it.effect.each(["active", "revoked", "moved", "restored", "unrelated"] as const)(
    "a property dependency reopens as the workflow owner after a restart (%s)",
    (mode, { expect }) =>
        Effect.gen(function* () {
            const directory = s.ontology({
                id: "accounts",
                user: s.string(),
                context: { type: s.struct({ invitation: s.optional(s.string()) }) },
                objectTypes: {
                    Account: s.objectType({
                        primaryKey: "id",
                        properties: {
                            id: s.string(),
                            access: s.egressReference("access"),
                            archive: s.optional(s.egressReference("archive")),
                        },
                    }),
                },
                actionTypes: ({ createObject, objectReference }) => ({
                    authorize: s.actionType({
                        parameters: { id: s.string() },
                        program: ({ id }) => [
                            createObject("Account", { id, access: deriveEgress("access") }),
                        ],
                    }),
                    remove: s.actionType({
                        parameters: { account: objectReference("Account") },
                        program: ({ account }) => [deleteObject(account)],
                    }),
                }),
                policy: {
                    objects: {
                        select: [
                            sub("accounts", {
                                from: { source: { objectType: "Account" }, binding: "a" },
                                where: is(field("a", "id"), user()),
                                select: ["id", "access"].map((k) => selectField(k, field("a", k))),
                            }),
                        ],
                    },
                    actions: ["authorize", "remove"].map((actionType) => ({
                        actionType,
                        check: literal(true),
                    })),
                },
            });
            const destination = egressAuthority("https://delivery.example");
            const moved = egressAuthority("https://new.example");
            const buildWorkspace = (grant: typeof destination, archive = destination) => {
                const accounts = provide(implementOntology(directory), { access: grant, archive });
                const access = compose({
                    id: "directory",
                    imports: { accounts: provide(proxy(directory), { upstream: accounts }) },
                });
                const api = getObject(access, "Account", "alice").access;
                const app = shippingApp(api);
                return compose({
                    id: "workspace",
                    imports: { access, shipping: app, activity: workflowActivity(app) },
                });
            };
            const workspace = buildWorkspace(destination);
            const runtime = yield* Platform;
            const disk = yield* Effect.scope;
            const deployments = makeDeployments(
                (yield* runtime.acquire({ owner: "shipping", namespace: "catalog" })).tables
            );
            const calls: unknown[] = [];
            const outcomes: boolean[] = [];
            const retained = Platform.of({
                acquire: (key) => Scope.provide(runtime.acquire(key), disk),
                egress: {
                    version: "test",
                    allow: [destination, moved, egressAuthority("https://contacts.example")],
                    fetch: (req) =>
                        Effect.gen(function* () {
                            calls.push([req.url, yield* CurrentUser]);
                            return new Response("OK");
                        }),
                },
            });
            const handlers = implementOntology(shipping, {
                functions: {
                    inspect: shippingHandlers.functions.inspect.run,
                    deliver: {
                        imports: { api: s.egressReference() },
                        run: (_, { effect, env }) =>
                            Effect.gen(function* () {
                                const remote = yield* effect.egress.open(env.api);
                                yield* remote.fetch("/check");
                                return "sent";
                            }).pipe(
                                Effect.onExit((exit) =>
                                    Effect.sync(() => {
                                        outcomes.push(exit._tag === "Success");
                                    })
                                )
                            ),
                    },
                },
            });
            const boot = Effect.fnUntraced(function* (install: boolean) {
                const host = yield* makeHost({
                    deployments,
                    loadJavaScript: () =>
                        Effect.succeed({
                            inspect: handlers.functions.inspect,
                            deliver: handlers.functions.deliver.run,
                        }),
                }).pipe(Effect.provideService(Platform, retained));
                if (install) yield* host.deploy("workspace", build(workspace));
                else if (mode === "unrelated")
                    yield* host.deploy("workspace", build(buildWorkspace(destination, moved)));
                else if (mode === "moved" || mode === "restored") {
                    yield* host.deploy("workspace", build(buildWorkspace(moved)));
                    // Returning to the original origin still requires a new approval.
                    if (mode === "restored") yield* host.deploy("workspace", build(workspace));
                }
                const binding = yield* host.bind("workspace", workspace.ontology);
                yield* binding.get({ user: "visitor", invitation: "private" });
                return (yield* binding.get({ user: "alice" })).backend;
            });
            yield* Effect.scoped(
                Effect.gen(function* () {
                    const client = yield* boot(true);
                    yield* client.applyAction({
                        id: "authorize",
                        name: "authorize",
                        parameters: { id: "alice" },
                    });
                    yield* client.applyAction({ id: "send", name: "send", parameters: {} });
                    // Restart during the wait. The deadline is relative to the first
                    // durable claim, which can still be pending when apply returns.
                    const runs = readObjects(client, listed);
                    const started = yield* settled(runs, (r) => r.rows[0]?.value.status === "sleeping");
                    expect(started.rows[0]?.value.status).toBe("sleeping");
                })
            );
            const resumed = yield* boot(false);
            const replaced = mode === "moved" || mode === "restored";
            if (mode === "revoked" || replaced)
                yield* resumed.applyAction({
                    id: "remove",
                    name: "remove",
                    parameters: { account: "alice" },
                });
            // Reapproving the account does not authorize a pending delivery.
            if (replaced)
                yield* resumed.applyAction({ id: "new", name: "authorize", parameters: { id: "alice" } });
            yield* TestClock.adjust(100);
            // The clock only schedules delivery. Wait for its durable result
            // before inspecting callbacks so a slow authorization read cannot
            // race a fixed number of synchronous observations.
            const runs = yield* settled(readObjects(resumed, listed), (r) =>
                ["failed", "completed", "uncertain"].includes(String(r.rows[0]?.value.status))
            );
            if (replaced) {
                expect(calls).toEqual([]);
                expect(runs.rows[0]?.value).toMatchObject({ status: "failed", failure: "ContractChanged" });
                expect(outcomes).toEqual([]);
                return;
            }
            expect(runs.rows[0]?.value.status).toBe(mode === "revoked" ? "failed" : "completed");
            expect(outcomes).toEqual([mode !== "revoked"]);
            expect(calls).toEqual(mode === "revoked" ? [] : [["https://delivery.example/check", "alice"]]);
        }).pipe(Effect.scoped, Effect.provide(platform))
);

it.effect("a projected clock observes only the authorized heads and removals", ({ expect }) =>
    Effect.gen(function* () {
        const host = yield* makeHost();
        yield* host.deploy("calendar", build(scheduled));
        const binding = yield* host.bind("calendar", ontology);
        const { backend: edit } = yield* binding.get({ user: "editor" });
        const robot = yield* binding.get({ user: "robot" });
        const insert = (id: string, owner: string, at: number) =>
            edit.applyAction({
                id,
                name: "add",
                parameters: { id, owner, at: Temporal.Instant.fromEpochMilliseconds(at), sent: false },
            });
        yield* insert("hidden", "bob", 10);
        yield* insert("mine", "robot", 20);
        const frames: LiveQueryBatch[] = [];
        const { document } = compileQuery({ due });
        const consumer = yield* liveQuery(robot.backend, robot.ir, document).pipe(
            Stream.runForEach((frame) =>
                Effect.sync(() => {
                    frames.push(frame);
                })
            ),
            Effect.forkScoped
        );
        yield* TestClock.adjust(10);
        expect(consumer.pollUnsafe()).toBeUndefined();
        expect(frames).toMatchObject([{ reset: true, roots: { due: { rows: [] } } }]);
        yield* TestClock.adjust(10);
        expect(frames[1]).toMatchObject({
            reset: false,
            roots: { due: { rows: [{ value: { task: "mine" } }] } },
        });
        yield* robot.backend.applyAction({ id: "done", name: "finish", parameters: { task: "mine" } });
        yield* TestClock.adjust(0);
        expect(frames[2]).toMatchObject({ reset: false, roots: { due: { removed: ["mine"] } } });
        expect(frames.map((b) => Object.keys(b.roots))).toEqual([["due"], ["due"], ["due"]]);
    }).pipe(Effect.scoped, Effect.provide(platform))
);
