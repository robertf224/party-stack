import { module, schema as s } from "@party-stack/ontology-spec";
import { and, eq, lte, now, queryBuilder } from "@party-stack/ontology-spec/query";
import { buildModule } from "@party-stack/ontology-storage/module";
import { Effect } from "effect";
import { expect, test } from "vite-plus/test";
import { draftFoundryMonitor, foundryTarget } from "./index.js";

const ontologyRid = "ri.ontology.main.ontology.help";
const objectTypeRid = "ri.ontology.main.object-type.ticket";
const actionTypeRid = "ri.actions.main.action-type.assign";
const parameterRid = "ri.actions.main.parameter.target";
const target = foundryTarget({ baseUrl: "https://foundry.example", ontologyRid, connection: {} });
const ontology = s.ontology({
    id: ontologyRid,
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
const batch = module({
    ontology,
    automations: ({ onEnter }) => ({
        dispatch: onEnter(ready, { action: "assign", concurrency: 4 }),
        all: onEnter(
            tickets.select(({ t }) => ({ ticket: t.id })),
            { action: "assign" }
        ),
        broad: onEnter(
            tickets
                .where(({ t }) => and(eq(t.stage, "READY"), eq(t.stage, t.expected)))
                .select(({ t }) => ({ ticket: t.id })),
            { action: "assign" }
        ),
        windowed: onEnter(
            tickets.limit(1).select(({ t }) => ({ ticket: t.id })),
            { action: "assign" }
        ),
        late: onEnter(
            tickets.where(({ t }) => lte(t.due, now())).select(({ t }) => ({ ticket: t.id })),
            { action: "assign" }
        ),
        unbound: onEnter(ready, { action: "legacy" }),
        string: onEnter(ready, { action: "byName" }),
    }),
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
            subscribers: [
                {
                    subscriberType: { type: "user", user: { userId: options.userId } },
                    triggerEffects: {
                        invoke: {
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
test("a local service context or a JS override cannot silently become a native action", async () => {
    const context = { type: s.struct({ user: s.string() }).ir };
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

test("a dynamic catalog cannot be lowered to one static Foundry monitor", async () => {
    const settings = s.ontology({
        id: ontologyRid,
        objectTypes: {
            Rule: s.objectType({ primaryKey: "id", properties: { id: s.string(), definition: s.unknown() } }),
        },
    });
    const rules = queryBuilder<typeof settings.Type>()
        .from({ r: "Rule" })
        .select(({ r }) => ({ id: r.id, definition: r.definition }));
    const dynamic = buildModule(
        module({ ontology: settings, automations: ({ fromCatalog }) => ({ custom: fromCatalog(rules) }) })
    );
    const plan = await Effect.runPromise(target.plan(dynamic));
    expect(plan.automations).toMatchObject([{ name: "custom", kind: "unsupported", reason: "catalog" }]);
    expect(plan.blockers.length).toBeGreaterThan(0);
});
