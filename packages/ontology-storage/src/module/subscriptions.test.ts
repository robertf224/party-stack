import { onEnter, onSchedule } from "@party-stack/ontology-spec";
import { implementation, schema as s } from "@party-stack/ontology-spec";
import { and, eq, lte, now, queryBuilder } from "@party-stack/ontology-spec/query";
import { expect, test } from "vite-plus/test";
import { moduleObjects } from "./objects.js";
import { buildModule, decodeRelease, encodeRelease, verifyRelease, verifyGraph, build } from "./index.js";

const ontology = s.ontology({
    id: "queue",
    objectTypes: {
        Automation: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), subscription: s.subscription() },
        }),

        Ticket: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), ready: s.boolean(), after: s.timestamp() },
        }),
    },
    actionTypes: ({ objectReference }) => ({
        assign: s.actionType({ parameters: { ticket: objectReference("Ticket") } }),
        archive: s.actionType({ parameters: { ticket: objectReference("Ticket") } }),
        toggle: s.actionType({ parameters: { enabled: s.boolean() } }),
        verify: s.actionType({ parameters: { ticket: s.string() }, returnType: s.workflowRun() }),
        process: s.actionType({ parameters: { ticket: s.string() }, returnType: s.workflowRun() }),
    }),
});
const tickets = queryBuilder<typeof ontology.Type>().from({ t: "Ticket" });
const pending = tickets
    .where(({ t }) => and(eq(t.ready, true), lte(t.after, now())))
    .select(({ t }) => ({ ticket: t.id }));
const queue = implementation({
    ontology,
    objects: {
        Automation: [
            { id: "dispatch", subscription: onEnter(pending, { key: "ticket", actionType: "assign" }) },
        ],
    },
});

test("a portable rule changes a release independently of its schema and survives graph packaging", () => {
    const release = buildModule(queue);
    const implicit = implementation({
        ontology,
        objects: {
            Automation: [{ id: "dispatch", subscription: onEnter(pending, { actionType: "assign" }) }],
        },
    });
    expect(buildModule(implicit).id).toEqual(release.id);
    const plain = buildModule({ ontology });
    expect(release.id).not.toEqual(plain.id);
    expect(release.manifest.revision).toBe(plain.manifest.revision);
    expect(decodeRelease(encodeRelease(release), release.id).manifest.objects).toEqual(queue.objects);
    const graph = verifyGraph(build(queue));
    expect(graph.releases[release.id]?.manifest.objects).toEqual(queue.objects);
    const other = { ...queue.objects.Automation[0]!.subscription, actionType: "archive" };
    expect(() =>
        verifyRelease({
            ...release,
            manifest: {
                ...release.manifest,
                objects: { Automation: [{ id: "dispatch", subscription: other }] },
            },
        })
    ).toThrow(/identity|release|digest/i);
});

test("release validation rejects a source, key or destination that no longer fits", () => {
    const dispatch = queue.objects.Automation[0]!.subscription;
    if (!dispatch.actionType) throw new Error("Expected an action automation.");
    for (const invalid of [
        { ...dispatch, query: { select: [] } },
        { ...dispatch, key: "missing" },
        ...[0, 0.5, 33].map((concurrency) => ({ ...dispatch, concurrency })),
        { ...dispatch, actionType: "toggle" },
        { ...dispatch, actionType: "dropped" },
    ])
        expect(() =>
            buildModule({ ontology, objects: { Automation: [{ id: "dispatch", subscription: invalid }] } })
        ).toThrow(/trigger|automation|subscription/i);
    expect(() =>
        buildModule({ ontology, objects: { Automation: [{ id: " ", subscription: dispatch }] } })
    ).toThrow(/stable primary key/i);
    const missing = { ...ontology, objectTypes: [] };
    expect(() => buildModule({ ontology: missing, objects: queue.objects })).toThrow(
        /revision|object|automation/i
    );
});

export function typeTests() {
    implementation({
        ontology,
        objects: {
            Automation: [
                {
                    id: "ok",
                    subscription: onSchedule(
                        { every: { minutes: 10 } },
                        { actionType: "toggle", parameters: { enabled: true } }
                    ),
                },
            ],
        },
    });
    const timer = { every: 100 };
    implementation({
        ontology,
        // @ts-expect-error Invalid schedule action.
        objects: {
            Automation: [{ id: "unknown", subscription: onSchedule(timer, { actionType: "unknown" }) }],
        },
    });
    implementation({
        ontology,
        // @ts-expect-error Missing enabled.
        objects: {
            Automation: [{ id: "missing", subscription: onSchedule(timer, { actionType: "toggle" }) }],
        },
    });
    const invalid = onSchedule(timer, { actionType: "toggle", parameters: { enabled: 1 } });
    implementation({
        ontology,
        // @ts-expect-error Incorrect action parameter type.
        objects: { Automation: [{ id: "invalid", subscription: invalid }] },
    });
    // @ts-expect-error The key must be present on the selected row.
    onEnter(pending, { key: "absent", actionType: "archive" });
    const unknown = onEnter(pending, { key: "ticket", actionType: "close" });
    implementation({
        ontology,
        // @ts-expect-error The action does not exist.
        objects: { Automation: [{ id: "unknown", subscription: unknown }] },
    });
    const toggle = onEnter(pending, { key: "ticket", actionType: "toggle" });
    implementation({
        ontology,
        // @ts-expect-error The action needs an enabled parameter.
        objects: { Automation: [{ id: "toggle", subscription: toggle }] },
    });
}

test("a durable program backs a regular action and ships as one verified artifact", () => {
    const definition = implementation({
        ontology,
        actions: {
            process: {
                workflow: ({ query, parameters, invoke, waitFor, sleep }) => {
                    invoke("assign", parameters);
                    sleep(100);
                    waitFor(
                        query
                            .from({ t: "Ticket" })
                            .where(({ t }) => eq(t.id, parameters.ticket))
                            .select(({ t }) => ({ id: t.id })),
                        { timeoutMs: 5_000 }
                    );
                    invoke("archive", parameters);
                },
            },
        },
        objects: {
            Automation: [{ id: "dispatch", subscription: onEnter(pending, { actionType: "process" }) }],
        },
    });
    const release = buildModule(definition);
    const copy = decodeRelease(encodeRelease(release), release.id);
    const binding = copy.manifest.implementation.actions!.process!;
    if (binding.kind !== "workflow") throw new Error("Missing workflow implementation.");
    expect(Object.keys(copy.artifacts)).toEqual([binding.artifact]);
    expect(moduleObjects(copy.manifest)[0]?.subscriptions.subscription).toMatchObject({
        kind: "onEnter",
        actionType: "process",
    });
    expect(release.id).not.toEqual(buildModule(queue).id);
    const program = definition.actions.process.program;
    expect(() =>
        buildModule({ ontology, actions: { process: { program: { ...program, steps: [] } } } })
    ).toThrow(/steps/);
    expect(() => buildModule({ ontology, actions: { assign: { program } } })).toThrow(/run reference/);
    expect(() => verifyRelease({ ...copy, artifacts: { [binding.artifact]: "{}" } })).toThrow(/artifact/);
});

test("durable submissions cannot recurse through invoke or through a selected batch", () => {
    const verify = implementation({
        ontology,
        actions: {
            verify: {
                workflow: ({ parameters, invoke }) => {
                    invoke("process", parameters);
                },
            },
        },
    });
    const process = implementation({
        ontology,
        actions: {
            process: {
                workflow: ({ forEach }) => {
                    forEach(pending, { action: "verify" });
                },
            },
        },
    });
    expect(() => buildModule(verify)).not.toThrow();
    expect(() => buildModule({ ...verify, actions: { ...verify.actions, ...process.actions } })).toThrow(
        /Recursive durable/
    );
    expect(() => buildModule({ ...verify, actions: { process: verify.actions.verify } })).toThrow(
        /Recursive durable/
    );
});
