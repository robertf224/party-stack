import { it } from "@effect/vitest";
import { readObjects } from "@party-stack/ontology-backend";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { implementOntology, schema as s, onSchedule, onEnter } from "@party-stack/ontology-spec";
import { queryBuilder } from "@party-stack/ontology-spec/query";
import { eq, field, inArray } from "@party-stack/ontology-storage";
import { buildModule } from "@party-stack/ontology-storage/module";
import { Effect } from "effect";
import { foundryTarget } from "../config/index.js";
import { foundryAutomateOntology, makeFoundryAutomateBackend } from "./index.js";
import type { ConnectionEgress } from "@party-stack/connect";

const baseUrl = "https://foundry.example";
const monitorApi = "/monitors/api";
const parentRid = "ri.compass.main.folder.app";
const ontologyRid = "ri.ontology.main.ontology.demo";
const objectId = "ri.ontology.main.object-type.ticket";
const sweepId = "ri.actions.main.action-type.sweep";
const rid = "ri.object-sentinel.main.monitor.first";
const nextRid = "ri.object-sentinel.main.monitor.second";
const actor = { id: "operator" };
const valid = { errors: [], warnings: [], projectScopeIssues: [] };
const saved = { locator: { rid, version: 1 }, failures: [] };
const resource = {
    rid,
    type: "OBJECT_SENTINEL_MONITOR",
    displayName: "Cleanup",
    parentFolderRid: parentRid,
    trashStatus: "NOT_TRASHED",
};
const snapshot = (version: number) => ({
    monitors: { [rid]: { version, metadata: { rid, subscribers: ["private"] } } },
});
const flags = "ri.actions.main.parameter.enabled";
const count = "ri.actions.main.parameter.count";
const ratio = "ri.actions.main.parameter.ratio";
const app = s.ontology({
    id: ontologyRid,
    objectTypes: { Ticket: s.objectType({ id: objectId, primaryKey: "id", properties: { id: s.string() } }) },
    actionTypes: (scope) => ({
        sweep: s.actionType({
            id: sweepId,
            parameters: {
                enabled: { type: s.boolean(), id: flags },
                take: { type: s.integer(), id: count },
                ratio: { type: s.double(), id: ratio },
            },
        }),
        assign: s.actionType({
            id: "ri.actions.main.action-type.assign",
            parameters: {
                ticket: { type: scope.objectReference("Ticket"), id: "ri.actions.main.parameter.ticket" },
            },
        }),
    }),
});
const definition = onSchedule(
    { every: { minutes: 10 } },
    { actionType: "sweep", parameters: { enabled: false, take: 1, ratio: 1 } }
);
const title = "Cleanup";
const request = { id: "call", name: "createAutomation", parameters: { title, definition } };
const release = buildModule(
    implementOntology(app, {
        objects: [
            {
                ontology: foundryAutomateOntology,
                values: {
                    Automation: [{ id: "desired", title, subscription: definition }],
                },
            },
        ],
    })
);
const enter = onEnter(
    queryBuilder<typeof app.Type>()
        .from({ t: "Ticket" })
        .select(({ t }) => ({ ticket: t.id })),
    { actionType: "assign" }
);
function setup(...replies: unknown[]) {
    const calls: Request[] = [];
    const egress: ConnectionEgress = {
        fetch: (input) =>
            Effect.sync(() => {
                calls.push(new Request(input));
                if (!replies.length) throw new Error("Unexpected request.");
                const reply = replies.shift();
                return reply instanceof Response ? reply : Response.json(reply);
            }),
        createWebSocket: () => Effect.die("Unexpected websocket"),
    };
    return {
        calls,
        options: { baseUrl, egress, monitorApi, folder: parentRid, ontology: ontologyRid, release },
    };
}
const read = objectSubset("Automation");
it.effect(
    "a module plan and a direct action produce the same disabled draft and read back the provider version",
    ({ expect }) =>
        Effect.gen(function* () {
            const { options, calls } = setup(
                actor,
                valid,
                saved,
                { data: { [rid]: resource } },
                snapshot(2),
                { data: { [rid]: resource } },
                snapshot(3)
            );
            const target = foundryTarget({ baseUrl, ontologyRid, connection: {} });
            const [plan] = (yield* target.plan(release)).automations;
            if (plan?.kind !== "time" || !plan.create) throw new Error("Expected a scheduled monitor.");
            expect(plan.source).toEqual({
                ontology: foundryAutomateOntology.id,
                objectType: "Automation",
                key: "desired",
                property: "subscription",
            });
            expect(plan.create).toEqual({ name: "createAutomation", parameters: request.parameters });
            expect(release.manifest.ontology.objectTypes.map((x) => x.name)).toEqual(["Ticket"]);
            const backend = yield* makeFoundryAutomateBackend(options);
            expect(backend.supportsIdempotency).toBe(false);
            const receipt = yield* backend.applyAction({ id: "call", ...plan.create });
            expect(receipt).toEqual({
                outcome: "committed",
                operationId: "call",
                result: rid,
                affected: [{ objectType: "Automation", keys: [rid] }],
            });
            expect(calls[0]!.url).toBe(baseUrl + "/api/v2/admin/users/getCurrent");
            expect(calls[1]!.url).toBe(baseUrl + monitorApi + "/validation/v0/validate-create");
            expect(calls[1]!.method).toBe("POST");
            expect(calls[2]!.url).toBe(baseUrl + monitorApi + "/registry/v0/monitors");
            expect(calls[2]!.method).toBe("POST");
            const payload = yield* Effect.promise(() => calls[2]!.json());
            expect(yield* Effect.promise(() => calls[1]!.json())).toEqual({ request: payload });
            const effects = Object.keys(payload.metadata.subscribers[0].triggerEffects);
            expect(effects).toEqual([
                expect.stringMatching(
                    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
                ),
            ]);
            expect(payload).toMatchObject({
                publishOnCreate: false,
                shouldExecuteAfterCreate: false,
                parentRid,
                name: title,
                logic: {
                    type: "schedule",
                    schedule: {
                        timeZone: "UTC",
                        cronExpression: "*/10 * * * *",
                        displayMetadata: { useCronStringConfig: true },
                        setStartTimeOnSave: false,
                    },
                },
                metadata: {
                    disabled: {
                        isDisabledIndefinitely: true,
                        reason: { type: "userProvided", userProvided: { reason: expect.any(String) } },
                    },
                    expiry: {},
                    globalEffectExecutionSettings: {
                        batchSize: 1,
                        effectOrdering: { type: "defaultEffectOrdering", defaultEffectOrdering: effects },
                    },
                    subscribers: [
                        {
                            subscriberType: { type: "user", user: { userId: "operator" } },
                            triggerEffects: {
                                [effects[0]!]: {
                                    action: {
                                        actionTypeRid: sweepId,
                                        actionInputs: {
                                            [flags]: {
                                                type: "staticValue",
                                                staticValue: { type: "boolean", boolean: false },
                                            },
                                            [count]: {
                                                type: "staticValue",
                                                staticValue: { type: "integer", integer: 1 },
                                            },
                                            [ratio]: {
                                                type: "staticValue",
                                                staticValue: { type: "double", double: 1 },
                                            },
                                        },
                                    },
                                },
                            },
                        },
                    ],
                },
            });
            for (const version of [2, 3]) {
                const selection = objectSubset("Automation", { where: eq(field("id"), rid) });
                const { rows } = yield* readObjects(backend, selection);
                expect(rows).toEqual([
                    {
                        key: rid,
                        value: {
                            id: rid,
                            title,
                            subscription: { subscriptionId: JSON.stringify([baseUrl, rid, version]) },
                        },
                    },
                ]);
            }
            expect(calls[3]!.url).toBe(baseUrl + "/api/v2/filesystem/resources/getBatch");
            expect(yield* Effect.promise(() => calls[3]!.json())).toEqual([{ resourceRid: rid }]);
            expect(calls[4]!.method).toBe("PUT");
            expect(calls[4]!.url).toBe(baseUrl + monitorApi + "/registry/v0/monitors-getMonitors");
            expect(yield* Effect.promise(() => calls[4]!.json())).toEqual({ monitorRids: [rid] });
        })
);
it.effect(
    "only a host-verified object set in the destination ontology can drive an entry trigger",
    ({ expect }) =>
        Effect.gen(function* () {
            const { options, calls } = setup(actor, valid, saved);
            const action = { ...request, parameters: { title, definition: enter } };
            const without = yield* makeFoundryAutomateBackend(options);
            expect(yield* Effect.flip(without.applyAction(action))).toMatchObject({
                kind: "InvalidConfiguration",
            });
            expect(calls).toHaveLength(0);
            const versionedObjectSetRid = "ri.object-set.main.versioned-object-set.saved";
            const backend = yield* makeFoundryAutomateBackend({
                ...options,
                resolveObjectSet: (plan) =>
                    Effect.succeed({ ontologyRid, versionedObjectSetRid, objectSet: plan.objectSet }),
            });
            const receipt = yield* backend.applyAction(action);
            expect(receipt.result).toBe(rid);
            expect(yield* Effect.promise(() => calls[2]!.json())).toMatchObject({
                logic: {
                    event: {
                        eventType: { objectSetEvent: { versionedObjectSetRid, eventType: "OBJECT_ADDED" } },
                    },
                },
            });
        })
);
it.effect(
    "no request can select another subscriber, send extra settings or cross the egress origin",
    ({ expect }) =>
        Effect.gen(function* () {
            const { options, calls } = setup();
            const backend = yield* makeFoundryAutomateBackend(options);
            for (const parameters of [
                { ...request.parameters, userId: "victim" },
                { title, definition: { ...definition, userId: "victim" } },
                { title, definition: { ...definition, actionType: "unknown" } },
                { title, definition: { ...definition, intervalMs: 101 } },
                { title, definition: { ...definition, parameters: { enabled: "false", take: 0, ratio: 1 } } },
            ])
                expect(yield* Effect.flip(backend.applyAction({ ...request, parameters }))).toMatchObject({
                    actionOutcome: "not-committed",
                });
            for (const monitorApi of [
                "https://other.example/api",
                "//other.example/api",
                "http://foundry.example/api",
            ])
                expect(
                    yield* Effect.flip(makeFoundryAutomateBackend({ ...options, monitorApi }))
                ).toMatchObject({ kind: "InvalidConfiguration" });
            expect(calls).toHaveLength(0);
        })
);
it.effect("validate the draft before creating anything in Compass", ({ expect }) =>
    Effect.gen(function* () {
        for (const reply of [
            { ...valid, errors: [{}] },
            { ...valid, projectScopeIssues: [{}] },
            {},
            new Response(null, { status: 400 }),
        ]) {
            const { options, calls } = setup(actor, reply);
            const backend = yield* makeFoundryAutomateBackend({ ...options, monitorApi: undefined });
            expect(yield* Effect.flip(backend.applyAction(request))).toMatchObject({
                actionOutcome: "not-committed",
            });
            expect(calls.map((call) => call.url)).toEqual([
                baseUrl + "/api/v2/admin/users/getCurrent",
                baseUrl + "/object-sentinel/api/validation/v0/validate-create",
            ]);
        }
    })
);
it.effect("never retry ambiguous or malformed responses as a fresh create", ({ expect }) =>
    Effect.gen(function* () {
        for (const reply of [
            // Even a 400 from create can leave a resource in the folder.
            new Response(null, { status: 400 }),
            new Response(null, { status: 503 }),
            new Response("not JSON"),
            {},
            { ...saved, failures: ["bad"] },
            { ...saved, locator: { ...saved.locator, branchRid: "branch" } },
        ]) {
            const { options, calls } = setup(actor, valid, reply);
            const backend = yield* makeFoundryAutomateBackend(options);
            expect(yield* Effect.flip(backend.applyAction(request))).toMatchObject({
                actionOutcome: "unknown",
                retryable: false,
            });
            expect(calls).toHaveLength(3);
        }
        const { options } = setup(actor, valid, new Response(null, { status: 403 }));
        const backend = yield* makeFoundryAutomateBackend(options);
        expect(yield* Effect.flip(backend.applyAction(request))).toMatchObject({
            kind: "Forbidden",
            actionOutcome: "not-committed",
        });
    })
);
it.effect(
    "point queries respect the same folder, visibility and trash boundaries as paged reads",
    ({ expect }) =>
        Effect.gen(function* () {
            const outsider = { ...resource, rid: nextRid, parentFolderRid: "ri.compass.main.folder.more" };
            const trashed = { ...resource, rid: nextRid, trashStatus: "DIRECTLY_TRASHED" };
            const { options, calls } = setup(
                { data: [outsider], nextPageToken: "continue" },
                { data: [resource, trashed] },
                snapshot(3),
                { data: { [rid]: resource, [nextRid]: outsider } },
                snapshot(3),
                { data: [resource] },
                { monitors: {} }
            );
            const backend = yield* makeFoundryAutomateBackend(options);
            const list = yield* readObjects(backend, read);
            expect(new URL(calls[1]!.url).searchParams.get("pageToken")).toBe("continue");
            expect(list.rows.map((r) => r.key)).toEqual([rid]);
            const both = yield* readObjects(
                backend,
                objectSubset("Automation", { where: inArray(field("id"), [rid, nextRid]) })
            );
            expect(both.rows).toEqual(list.rows);
            for (const i of [2, 4])
                expect(yield* Effect.promise(() => calls[i]!.json())).toEqual({ monitorRids: [rid] });
            expect((yield* readObjects(backend, read)).rows).toEqual([]);
        })
);
it.effect(
    "malformed identity, repeated pages and reads beyond budget fail without returning partial coverage",
    ({ expect }) =>
        Effect.gen(function* () {
            for (const replies of [
                [{ data: [resource] }, { monitors: { [rid]: { version: 1, metadata: { rid: nextRid } } } }],
                [
                    { data: [], nextPageToken: "again" },
                    { data: [], nextPageToken: "again" },
                ],
                [{ data: [resource] }, { monitors: { [rid]: { version: -3, metadata: { rid } } } }],
                [{ data: [resource] }, new Response("invalid")],
                [{ data: [{ ...resource, displayName: null }] }],
            ]) {
                const { options, calls } = setup(...replies);
                const backend = yield* makeFoundryAutomateBackend({ ...options, maxUnboundedRows: 1 });
                expect(yield* Effect.flip(readObjects(backend, read))).toMatchObject({
                    kind: "InvalidResponse",
                    retryable: false,
                });
                expect(calls.length).toBe(replies.length);
            }
            const { options, calls } = setup({ data: [resource, resource] });
            const backend = yield* makeFoundryAutomateBackend({ ...options, maxUnboundedRows: 1 });
            expect(yield* Effect.flip(readObjects(backend, read))).toMatchObject({ kind: "NotImplemented" });
            expect(calls).toHaveLength(1);
        })
);

it.effect(
    "a folder and ontology suffice to create a draft using the connected action contract",
    ({ expect }) =>
        Effect.gen(function* () {
            const calls: Request[] = [];
            let permitted = true;
            const egress: ConnectionEgress = {
                fetch: (input) =>
                    Effect.sync(() => {
                        const request = new Request(input);
                        calls.push(request);
                        const { pathname } = new URL(request.url);
                        if (pathname.endsWith("/actionTypes/search"))
                            return Response.json({
                                data: permitted
                                    ? [
                                          {
                                              apiName: "sweep",
                                              displayName: "Sweep",
                                              status: "ACTIVE",
                                              parameters: {},
                                              rid: sweepId,
                                              operations: [],
                                          },
                                      ]
                                    : [],
                            });
                        if (pathname.endsWith("/admin/users/getCurrent")) return Response.json(actor);
                        if (pathname.endsWith("/validation/v0/validate-create")) return Response.json(valid);
                        if (pathname.endsWith("/registry/v0/monitors")) return Response.json(saved);
                        return Response.json({ data: [], actionTypes: [], objectTypes: [] });
                    }),
                createWebSocket: () => Effect.die("Unexpected websocket"),
            };
            const backend = yield* makeFoundryAutomateBackend({
                baseUrl,
                egress,
                folder: parentRid,
                ontology: ontologyRid,
            });
            expect(calls).toHaveLength(0);
            const params = {
                title,
                definition: onSchedule({ every: { minutes: 10 } }, { actionType: "sweep" }),
            };
            const submit = (id: string) =>
                backend.applyAction({ name: "createAutomation", id, parameters: params });
            const receipt = yield* Effect.result(submit("first"));
            expect(receipt, JSON.stringify(calls.map((r) => r.url))).toMatchObject({
                _tag: "Success",
                success: { result: rid },
            });
            const draft = yield* Effect.promise(() => calls.at(-1)!.text());
            expect(draft).toContain(sweepId);
            permitted = false;
            expect(yield* Effect.flip(submit("second"))).toMatchObject({ actionOutcome: "not-committed" });
            expect(calls.filter((r) => r.url.endsWith("/registry/v0/monitors"))).toHaveLength(1);
        })
);
