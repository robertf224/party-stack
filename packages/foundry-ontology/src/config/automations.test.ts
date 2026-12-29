import { onEnter, onChange, onExit, onSchedule } from "@party-stack/ontology-spec";
import { implementation, schema as s } from "@party-stack/ontology-spec";
import { and, eq, lte, now, queryBuilder } from "@party-stack/ontology-spec/query";
import { buildModule } from "@party-stack/ontology-storage/module";
import { Effect } from "effect";
import { expect, test } from "vite-plus/test";
import { foundryAutomateOntology } from "../automate/index.js";
import { draftFoundryMonitor, foundryTarget } from "./index.js";

const ontologyRid = "ri.ontology.main.ontology.help";
const objectTypeRid = "ri.ontology.main.object-type.ticket";
const actionTypeRid = "ri.actions.main.action-type.assign";
const parameterRid = "ri.actions.main.parameter.target";
const target = foundryTarget({ baseUrl: "https://foundry.example", ontologyRid, connection: {} });
const ontology = s.ontology({
    id: ontologyRid,
    user: s.string(),
    objectTypes: {
        Ticket: s.objectType({
            id: objectTypeRid,
            primaryKey: "id",
            properties: { id: s.string(), stage: s.string(), expected: s.string(), due: s.timestamp() },
        }),
    },
    actionTypes: (scope) => ({
        assign: s.actionType({
            id: actionTypeRid,
            parameters: { ticket: { type: scope.objectReference("Ticket"), id: parameterRid } },
        }),
        legacy: s.actionType({
            id: "ri.actions.main.action-type.legacy",
            parameters: { ticket: scope.objectReference("Ticket") },
        }),
        byName: s.actionType({
            id: "ri.actions.main.action-type.plain",
            parameters: { ticket: { type: s.string(), id: parameterRid } },
        }),
    }),
});
const tickets = queryBuilder<typeof ontology.Type>().from({ t: "Ticket" });
const ready = tickets.where(({ t }) => eq(t.stage, "READY")).select(({ t }) => ({ ticket: t.id }));
const batch = implementation({
    ontology,
    objects: [
        {
            ontology: foundryAutomateOntology,
            values: {
                Automation: [
                    {
                        id: "dispatch",
                        title: "dispatch",
                        subscription: onEnter(ready, { actionType: "assign", concurrency: 4 }),
                    },
                    {
                        id: "all",
                        title: "all",
                        subscription: onEnter(
                            tickets.select(({ t }) => ({ ticket: t.id })),
                            { actionType: "assign" }
                        ),
                    },
                    {
                        id: "broad",
                        title: "broad",
                        subscription: onEnter(
                            tickets
                                .where(({ t }) => and(eq(t.stage, "READY"), eq(t.stage, t.expected)))
                                .select(({ t }) => ({ ticket: t.id })),
                            { actionType: "assign" }
                        ),
                    },
                    {
                        id: "windowed",
                        title: "windowed",
                        subscription: onEnter(
                            tickets.limit(1).select(({ t }) => ({ ticket: t.id })),
                            { actionType: "assign" }
                        ),
                    },
                    {
                        id: "late",
                        title: "late",
                        subscription: onEnter(
                            tickets.where(({ t }) => lte(t.due, now())).select(({ t }) => ({ ticket: t.id })),
                            { actionType: "assign" }
                        ),
                    },
                    {
                        id: "unbound",
                        title: "unbound",
                        subscription: onEnter(ready, { actionType: "legacy" }),
                    },
                    {
                        id: "initial",
                        title: "initial",
                        subscription: onEnter(ready, { actionType: "assign", includeExisting: true }),
                    },
                    {
                        id: "change",
                        title: "change",
                        subscription: onChange(ready, { actionType: "assign" }),
                    },
                    { id: "exit", title: "exit", subscription: onExit(ready, { actionType: "assign" }) },
                    { id: "string", title: "string", subscription: onEnter(ready, { actionType: "byName" }) },
                ],
            },
        },
    ],
});
const release = buildModule(batch);

test("only an exact per-object trigger can become a monitor", async () => {
    const plans = (await Effect.runPromise(target.plan(release))).automations;
    const byName = Object.fromEntries(
        plans.map((plan) => [plan.name, plan.kind === "unsupported" ? plan.reason : plan.kind])
    );
    expect(byName).toEqual({
        dispatch: "objectsAdded",
        all: "objectsAdded",
        broad: "filter",
        windowed: "shape",
        late: "clock",
        unbound: "identity",
        string: "action",
        initial: "shape",
        change: "shape",
        exit: "shape",
    });
    const filtered = plans.find((p) => p.name === "dispatch");
    expect(filtered).toMatchObject({
        objectTypeRid,
        actionTypeRid,
        parameterRid,
        objectSet: {
            type: "filter",
            objectSet: { type: "base", objectType: "Ticket" },
            where: { type: "eq", field: "stage", value: "READY" },
        },
    });
    expect(plans.find((p) => p.name === "all")).toMatchObject({
        concurrency: 1,
        objectSet: { type: "base", objectType: "Ticket" },
    });
});
test("a disabled draft binds the saved set, user and affected object by stable resource identities", async () => {
    const plans = (await Effect.runPromise(target.plan(release))).automations;
    const filtered = plans.find((p) => p.name === "dispatch");
    if (filtered?.kind !== "objectsAdded") throw new Error("Expected a candidate");
    const saved = {
        ontologyRid,
        objectSet: filtered.objectSet,
        versionedObjectSetRid: "ri.object-set.main.versioned-object-set.v1",
    };
    const options = { saved, userId: "test-service", parentRid: "ri.compass.main.folder.sandbox" };
    const draft = draftFoundryMonitor(filtered, options);
    const [effectId] = Object.keys(draft.metadata.subscribers[0]!.triggerEffects);
    expect(draft).toMatchObject({
        name: "dispatch",
        publishOnCreate: false,
        shouldExecuteAfterCreate: false,
        logic: {
            event: {
                eventType: {
                    objectSetEvent: {
                        eventType: "OBJECT_ADDED",
                        versionedObjectSetRid: saved.versionedObjectSetRid,
                    },
                },
            },
        },
        metadata: {
            disabled: { isDisabledIndefinitely: true },
            globalEffectExecutionSettings: { effectOrdering: { defaultEffectOrdering: [effectId] } },
            subscribers: [
                {
                    subscriberType: { type: "user", user: { userId: options.userId } },
                    triggerEffects: {
                        [effectId!]: {
                            action: {
                                actionTypeRid,
                                executionMode: { type: "perObject" },
                                executionSettings: { batchSize: 4 },
                                actionInputs: {
                                    [parameterRid]: {
                                        type: "affectedObject",
                                        affectedObject: { objectTypeRid },
                                    },
                                },
                            },
                        },
                    },
                },
            ],
        },
    });
    for (const replacement of [
        { ...saved, objectSet: { type: "base" as const, objectType: "Ticket" } },
        { ...saved, ontologyRid: "other" },
    ])
        expect(() => draftFoundryMonitor(filtered, { ...options, saved: replacement })).toThrow(
            /exact saved/
        );
});
test("the native account may supply user, but a saved set cannot depend on the opening session", async () => {
    const query = tickets
        .where(({ t, $context }) => eq(t.expected, $context.user))
        .select(({ t }) => ({ ticket: t.id }));
    const contextRule = buildModule(
        implementation({
            ontology,
            objects: [
                {
                    ontology: foundryAutomateOntology,
                    values: {
                        Automation: [
                            {
                                id: "mine",
                                title: "Mine",
                                subscription: onEnter(query, { actionType: "assign" }),
                            },
                        ],
                    },
                },
            ],
        })
    );
    const result = await Effect.runPromise(target.plan(contextRule));
    expect(result.automations).toMatchObject([{ kind: "unsupported", reason: "policy" }]);
});

test("a local service context or a JS override cannot silently become a native action", async () => {
    const context = { type: s.struct({ region: s.string() }).ir };
    const withContext = buildModule({ ...batch, ontology: { ...ontology, context } });
    const local = (await Effect.runPromise(target.plan(withContext))).automations;
    expect(local.every((p) => p.kind === "unsupported" && p.reason === "policy")).toBe(true);
    const override = buildModule({
        ...batch,
        actions: { assign: { javascript: "export function assign(){return { edits: [] }}" } },
    });
    const plans = (await Effect.runPromise(target.plan(override))).automations;
    expect(plans.find((p) => p.name === "dispatch")).toMatchObject({ kind: "unsupported", reason: "action" });
});

test("a Foundry target blocks the entire mixed release before acquiring credentials or starting a worker", async () => {
    const direct = foundryTarget({
        baseUrl: "https://foundry.example",
        ontologyRid,
        connection: {},
        deploy: {
            repositoryRid: "ri.repository.main.repo.code",
            runtime: { functionRid: "ri.functions.main.function.sample", version: "1.0.0" },
        },
    });
    const deployment = await Effect.runPromise(direct.plan(release));
    expect(deployment.blockers.join(" ")).toContain("broad (filter)");
    expect(deployment.blockers.join(" ")).toContain("Publishing monitors");
    const { Platform } = await import("@party-stack/runtime");
    const error = await Effect.runPromise(
        Effect.scoped(direct.deploy!(release)).pipe(
            Effect.provideService(Platform, { acquire: () => Effect.die("Unexpected credential lookup") }),
            Effect.flip
        )
    );
    expect(error).toEqual(new TypeError(deployment.blockers.join(" ")));
});

test("object-owned subscriptions cannot be lowered to one static Foundry monitor", async () => {
    const settings = s.ontology({
        id: ontologyRid,
        objectTypes: {
            Rule: s.objectType({
                primaryKey: "id",
                properties: { id: s.string(), subscription: s.optional(s.subscription()) },
            }),
        },
    });
    const dynamic = buildModule(implementation({ ontology: settings }));
    const plan = await Effect.runPromise(target.plan(dynamic));
    expect(plan.blockers.join(" ")).toMatch(/subscription/i);
});

test("only an explicit system Automation can be a UTC time condition, but only for exact intervals and native actions", async () => {
    const settings = s.ontology({
        id: ontologyRid,
        objectTypes: {
            Reminder: s.objectType({
                primaryKey: "name",
                properties: { name: s.string(), tick: s.subscription() },
            }),
            Annotated: s.objectType({
                primaryKey: "name",
                properties: { name: s.string(), tick: s.subscription(), description: s.string() },
            }),
        },
        actionTypes: {
            sweep: s.actionType({
                id: actionTypeRid,
                parameters: { stage: { type: s.string(), id: parameterRid } },
            }),
        },
    });
    const sweep = { actionType: "sweep" as const, parameters: { stage: "READY" } };
    const release = buildModule(
        implementation({
            ontology: settings,
            objects: [
                {
                    ontology: foundryAutomateOntology,
                    values: {
                        Automation: [
                            {
                                id: "cleanup",
                                title: "Clean up",
                                subscription: onSchedule({ every: { minutes: 10 } }, sweep),
                            },
                            {
                                id: "odd",
                                title: "odd",
                                subscription: onSchedule({ every: { minutes: 7 } }, sweep),
                            },
                            {
                                id: "fast",
                                title: "fast",
                                subscription: onSchedule({ every: { seconds: 30 } }, sweep),
                            },
                            {
                                id: "daily",
                                title: "daily",
                                subscription: onSchedule({ every: { hours: 24 } }, sweep),
                            },
                        ],
                    },
                },
                {
                    values: {
                        Reminder: [{ name: "domain", tick: onSchedule({ every: { minutes: 10 } }, sweep) }],
                        Annotated: [
                            {
                                name: "extra",
                                tick: onSchedule({ every: { minutes: 5 } }, sweep),
                                description: "Keep me too",
                            },
                        ],
                    },
                },
            ],
        })
    );
    const { automations, blockers } = await Effect.runPromise(target.plan(release));
    expect(automations.find((x) => x.name === "Clean up")).toMatchObject({
        kind: "time",
        cron: "*/10 * * * *",
        timeZone: "UTC",
        actionTypeRid,
        parametersByRid: { [parameterRid]: { type: "string", string: "READY" } },
        source: { objectType: "Automation", key: "cleanup", property: "subscription" },
    });
    expect(automations.find((x) => x.name === "daily")).toMatchObject({ kind: "time", cron: "0 0 * * *" });
    for (const name of ["odd", "fast"])
        expect(automations.find((x) => x.name === name)).toMatchObject({
            kind: "unsupported",
            reason: "clock",
        });
    expect(automations.find((x) => x.name === "domain")).toMatchObject({
        kind: "unsupported",
        reason: "shape",
    });
    expect(automations.find((x) => x.name === "extra")).toMatchObject({
        kind: "unsupported",
        reason: "shape",
    });
    expect(blockers.join(" ")).toContain("Managed data");
    expect(blockers.join(" ")).toContain("Publishing monitors");
});
