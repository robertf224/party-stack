import { it } from "@effect/vitest";
import { readObjects } from "@party-stack/ontology-backend";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { onSchedule, provide } from "@party-stack/ontology-spec";
import { implementOntology, schema as s } from "@party-stack/ontology-spec";
import { updateObject, deleteObject, subscribe } from "@party-stack/ontology-spec/program";
import { build, generateMigration, module } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { authenticatedHost, session } from "./installation.fixture.js";

const fields = { id: s.string(), label: s.string() };
const ontology = s.ontology({
    id: "maintenance",
    objectTypes: {
        Preference: s.objectType({
            primaryKey: "id",
            properties: fields,
            lifecycle: { create: "add", update: "set", delete: "remove" },
        }),
        Job: s.objectType({ primaryKey: "id", properties: { ...fields, timer: s.subscription() } }),
    },
    actionTypes: (scope) => ({
        register: s.actionType({
            parameters: { id: s.string(), label: s.string(), definition: s.subscriptionDefinition() },
            program: ({ id, label, definition }) => [
                scope.createObject("Job", { id, label, timer: subscribe(definition) }),
            ],
        }),
        rename: s.actionType({
            parameters: { job: scope.objectReference("Job"), caption: s.string() },
            program: ({ job, caption }) => [updateObject(job, { label: caption })],
        }),
        replace: s.actionType({
            parameters: {
                job: scope.objectReference("Job"),
                label: s.string(),
                definition: s.subscriptionDefinition(),
            },
            program: ({ job, label, definition }) => [
                updateObject(job, { label, timer: subscribe(definition) }),
            ],
        }),
        remove: s.actionType({
            parameters: { item: scope.objectReference("Preference") },
            program: ({ item }) => [deleteObject(item)],
        }),
        cancel: s.actionType({
            parameters: { job: scope.objectReference("Job") },
            program: ({ job }) => [deleteObject(job)],
        }),
        add: s.actionType({
            parameters: fields,
            program: (args) => [scope.createObject("Preference", args)],
        }),
        set: s.actionType({
            parameters: { item: scope.objectReference("Preference"), label: s.string() },
            program: ({ item, label }) => [updateObject(item, { label })],
        }),
    }),
});
const configuration = (label: string, minutes = 10) =>
    build(
        implementOntology(ontology, {
            objects: {
                Preference: [{ id: "config", label }],
                Job: [
                    {
                        id: "test",
                        label,
                        timer: onSchedule(
                            { every: { minutes } },
                            { actionType: "set", parameters: { item: "output", label: "executed" } }
                        ),
                    },
                ],
            },
        })
    );
const empty = build(implementOntology(ontology));
const platform = Platform.layer(MemoryRuntime.layer);
const installer = session("publisher");
const host = authenticatedHost();
const output = { id: "output", name: "add", parameters: { id: "output", label: "idle" } };

it.effect("deployment owns individual objects and slots, independent of their names", ({ expect }) =>
    Effect.gen(function* () {
        const site = yield* host;
        yield* site.deploy("app", configuration("first"), installer);
        const entry = yield* site.bind("app", ontology);
        const open = entry.get({ user: "visitor" });
        const read = (type: string) =>
            Effect.flatMap(open, ({ backend }) => readObjects(backend, objectSubset(type))).pipe(
                Effect.map((x) => x.rows.map((row) => row.value))
            );
        const jobs = read("Job");
        const preferences = read("Preference");
        const timer = Effect.map(jobs, (rows) => rows[0]!.timer);
        const initial = yield* timer;
        expect(initial).toMatchObject({ subscriptionId: expect.any(String) });
        yield* (yield* open).backend.applyAction(output);
        yield* site.deploy("app", configuration("second"), installer);
        expect(yield* jobs).toEqual([{ id: "test", label: "second", timer: initial }]);
        expect(yield* preferences).toEqual([{ id: "config", label: "second" }, output.parameters]);
        yield* site.deploy("app", configuration("third", 20), installer);
        const replaced = yield* timer;
        expect(replaced).not.toEqual(initial);
        yield* TestClock.adjust(600_000);
        expect(yield* preferences).toContainEqual(output.parameters);
        yield* TestClock.adjust(600_000);
        for (let n = 0; n < 50 && !(yield* preferences).some((r) => r.label === "executed"); n++)
            yield* TestClock.adjust(0);
        expect(yield* preferences).toContainEqual({ id: "output", label: "executed" });
        yield* site.deploy("app", empty, installer);
        expect(yield* jobs).toEqual([]);
        expect(yield* preferences).toEqual([{ id: "output", label: "executed" }]);
        yield* site.deploy("app", configuration("again", 20), installer);
        expect(yield* timer).not.toEqual(replaced);
    }).pipe(Effect.provide(platform))
);

it.effect("matching keys do not confer authority to overwrite a user's object", ({ expect }) =>
    Effect.gen(function* () {
        const site = yield* host;
        yield* site.deploy("app", empty, installer);
        const entry = yield* site.bind("app", ontology);
        const open = entry.get({ user: "visitor" });
        const mine = { id: "config", label: "original" };
        yield* (yield* open).backend.applyAction({ id: "user", name: "add", parameters: mine });
        yield* site.deploy("app", configuration("attempt"), installer);
        expect(yield* Effect.flip(open)).toMatchObject({ kind: "Conflict" });
        yield* site.deploy("app", empty, installer);
        const view = yield* open;
        expect(
            (yield* readObjects(view.backend, objectSubset("Preference"))).rows.map((row) => row.value)
        ).toEqual([mine]);
        expect((yield* readObjects(view.backend, objectSubset("Job"))).rows).toEqual([]);
    }).pipe(Effect.provide(platform))
);

it.effect("a destructive reconcile detects external edits and rolls back the whole change", ({ expect }) =>
    Effect.gen(function* () {
        const site = yield* host;
        yield* site.deploy("app", configuration("initial"), installer);
        const entry = yield* site.bind("app", ontology);
        const open = entry.get({ user: "visitor" });
        const original = yield* open;
        const jobs = yield* readObjects(original.backend, objectSubset("Job"));
        yield* original.backend.applyAction({
            id: "user",
            name: "set",
            parameters: { item: "config", label: "edited" },
        });
        yield* site.deploy("app", empty, installer);
        expect(yield* Effect.flip(open)).toMatchObject({ kind: "Conflict" });
        yield* site.deploy("app", configuration("initial"), installer);
        const view = yield* open;
        expect(
            (yield* readObjects(view.backend, objectSubset("Preference"))).rows.map((row) => row.value)
        ).toEqual([{ id: "config", label: "edited" }]);
        expect((yield* readObjects(view.backend, objectSubset("Job"))).rows).toEqual(jobs.rows);
    }).pipe(Effect.provide(platform))
);

it.effect(
    "dropping a subscription owner through a schema migration retires its wake before the new release runs",
    ({ expect }) =>
        Effect.gen(function* () {
            const site = yield* host;
            yield* site.deploy("timers", empty, installer);
            const first = yield* (yield* site.bind("timers", ontology)).get({ user: "publisher" });
            yield* first.backend.applyAction(output);
            const start = (label: string, minutes: number) => ({
                id: label,
                name: "register",
                parameters: {
                    id: "job",
                    label,
                    definition: onSchedule(
                        { every: { minutes } },
                        { actionType: "set", parameters: { item: "output", label } }
                    ),
                },
            });
            yield* first.backend.applyAction(start("retired", 1));
            const after = s.ontology({
                id: "maintenance",
                objectTypes: {
                    Preference: s.objectType({ primaryKey: "id", properties: fields }),
                    Reminder: s.objectType({
                        primaryKey: "id",
                        properties: { ...fields, timer: s.subscription() },
                    }),
                },
                actionTypes: (scope) => ({
                    register: s.actionType({
                        parameters: {
                            id: s.string(),
                            label: s.string(),
                            definition: s.subscriptionDefinition(),
                        },
                        program: ({ id, label, definition }) => [
                            scope.createObject("Reminder", { id, label, timer: subscribe(definition) }),
                        ],
                    }),
                    set: s.actionType({
                        parameters: { item: scope.objectReference("Preference"), label: s.string() },
                        program: ({ item, label }) => [updateObject(item, { label })],
                    }),
                }),
            });
            const migration = generateMigration(ontology, after, {
                objects: { Job: false },
                actions: { register: false },
            });
            yield* site.deploy(
                "timers",
                build(implementOntology(after, { migrations: [migration] })),
                installer
            );
            const second = yield* (yield* site.bind("timers", after)).get({ user: "publisher" });
            yield* second.backend.applyAction(start("current", 2));
            const label = Effect.map(
                readObjects(second.backend, objectSubset("Preference")),
                (r) => r.rows[0]!.value.label
            );
            yield* TestClock.adjust(61_000);
            for (let i = 0; i < 25 && (yield* label) === "idle"; i++) yield* TestClock.adjust(0);
            expect(yield* label).toBe("idle");
            yield* TestClock.adjust(60000);
            for (let i = 0; i < 50 && (yield* label) !== "current"; i++) yield* TestClock.adjust(0);
            expect(yield* label).toBe("current");
        }).pipe(Effect.provide(platform))
);

const directoryFields = {
    id: s.string(),
    managers: s.list(s.struct({ account: s.objectReference("Employee") })),
    note: s.optional(s.string()),
};
const directory = s.ontology({
    id: "directory",
    objectTypes: { Employee: s.objectType({ primaryKey: "id", properties: directoryFields }) },
    actionTypes: (scope) => ({
        removeEmployee: s.actionType({
            parameters: { employee: scope.objectReference("Employee") },
            program: ({ employee }) => [deleteObject(employee)],
        }),
        hire: s.actionType({
            parameters: directoryFields,
            program: (args) => [scope.createObject("Employee", args)],
        }),
    }),
});
const employees = (cycle: boolean) =>
    build(
        implementOntology(directory, {
            objects: {
                Employee: [
                    { id: "a", managers: [{ account: "b" }, { account: "c" }] },
                    { id: "b", managers: [{ account: "c" }], note: "director" },
                    { id: "c", managers: cycle ? [{ account: "a" }] : [] },
                ],
            },
        })
    );
it.effect(
    "an install follows nested references regardless of order and rejects new cycles atomically",
    ({ expect }) =>
        Effect.gen(function* () {
            const site = yield* host;
            yield* site.deploy("people", employees(true), installer);
            const open = (yield* site.bind("people", directory)).get({ user: "publisher" });
            expect(yield* Effect.flip(open)).toMatchObject({
                message: "Cannot install cyclic or dangling managed object references.",
            });
            yield* site.deploy("people", employees(false), installer);
            const { backend } = yield* open;
            const { rows } = yield* readObjects(backend, objectSubset("Employee"));
            expect(rows.map((row) => row.key).sort()).toEqual(["a", "b", "c"]);
            expect(rows.find((row) => row.key === "b")?.value).toMatchObject({
                managers: [{ account: "c" }],
                note: "director",
            });
        }).pipe(Effect.provide(platform))
);

it.effect(
    "managed declarations return typed keys, reject abandoned targets, and release the graph",
    ({ expect }) =>
        Effect.gen(function* () {
            const { staff } = provide(
                module({
                    build(_, { object }) {
                        const staff = implementOntology(directory);
                        const manager = object(staff, "Employee", { id: "a", managers: [] });
                        object(staff, "Employee", { id: "z", managers: [{ account: manager.id }] });
                        if (false) {
                            // @ts-expect-error References use the declared key type.
                            const wrong: number = manager.id;
                            // @ts-expect-error Required fields come from the destination type.
                            object(staff, "Employee", { id: "broken" });
                            // @ts-expect-error The destination must exist.
                            object(staff, "Typo", { id: "no" });
                            expect(wrong).toBe(1);
                        }
                        return { staff };
                    },
                })
            );
            const site = yield* host;
            yield* site.deploy("staff", build(staff), installer);
            const open = (yield* site.bind("staff", directory)).get({ user: "publisher" });
            const query = Effect.flatMap(open, ({ backend }) =>
                readObjects(backend, objectSubset("Employee"))
            );
            expect((yield* query).rows).toHaveLength(2);
            const dangling = implementOntology(directory, {
                objects: { Employee: [{ id: "z", managers: [{ account: "a" }] }] },
            });
            yield* site.deploy("staff", build(dangling), installer);
            expect((yield* Effect.flip(open)).message).toContain("dangling");
            yield* site.deploy("staff", build(staff), installer);
            expect((yield* query).rows).toHaveLength(2);
            yield* site.deploy("staff", build(implementOntology(directory)), installer);
            expect((yield* query).rows).toHaveLength(0);
        }).pipe(Effect.provide(platform))
);

it.effect(
    "a renamed subscription owner keeps its existing wake until the new owner is deleted",
    ({ expect }) =>
        Effect.gen(function* () {
            const site = yield* host;
            yield* site.deploy("jobs", configuration("first", 1), installer);
            const initial = yield* (yield* site.bind("jobs", ontology)).get({ user: "publisher" });
            yield* initial.backend.applyAction(output);
            const prior = (yield* readObjects(initial.backend, objectSubset("Job"))).rows[0]!.value.timer;
            yield* TestClock.adjust(20_000);
            const after = s.ontology({
                id: "maintenance",
                objectTypes: {
                    Preference: s.objectType({ primaryKey: "id", properties: fields }),
                    Timer: s.objectType({
                        id: "Job",
                        primaryKey: "id",
                        properties: {
                            ...fields,
                            wake: { id: "timer", type: s.subscription() },
                        },
                    }),
                },
                actionTypes: (scope) => ({
                    set: s.actionType({
                        parameters: { item: scope.objectReference("Preference"), label: s.string() },
                        program: ({ item, label }) => [updateObject(item, { label })],
                    }),
                    stop: s.actionType({
                        parameters: { timer: scope.objectReference("Timer") },
                        program: ({ timer }) => [deleteObject(timer)],
                    }),
                }),
            });
            const migration = generateMigration(ontology, after);
            yield* site.deploy(
                "jobs",
                build(
                    implementOntology(after, {
                        migrations: [migration],
                        objects: {
                            Preference: [{ id: "config", label: "first" }],
                            Timer: [
                                {
                                    id: "test",
                                    label: "first",
                                    wake: onSchedule(
                                        { every: { minutes: 1 } },
                                        {
                                            actionType: "set",
                                            parameters: { item: "output", label: "executed" },
                                        }
                                    ),
                                },
                            ],
                        },
                    })
                ),
                installer
            );
            const current = yield* (yield* site.bind("jobs", after)).get({ user: "publisher" });
            expect((yield* readObjects(current.backend, objectSubset("Timer"))).rows[0]!.value.wake).toEqual(
                prior
            );
            const outputLabel = readObjects(current.backend, objectSubset("Preference")).pipe(
                Effect.map(({ rows }) => rows.find((r) => r.key === "output")?.value.label)
            );
            yield* TestClock.adjust(39_999);
            expect(yield* outputLabel).toBe("idle");
            yield* TestClock.adjust(1);
            for (let i = 0; i < 50 && (yield* outputLabel) === "idle"; i++) yield* Effect.yieldNow;
            expect(yield* outputLabel).toBe("executed");
            yield* current.backend.applyAction({ id: "cancel", name: "stop", parameters: { timer: "test" } });
            yield* current.backend.applyAction({
                id: "reset",
                name: "set",
                parameters: { item: "output", label: "reset" },
            });
            yield* TestClock.adjust(121_000);
            expect(yield* outputLabel).toBe("reset");
        }).pipe(Effect.provide(platform))
);
