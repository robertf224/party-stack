import { componentAction, lowerProgram, buildProgram } from "@party-stack/ontology-spec";
import { compose, implementation, onEnter, onSchedule, owned, schema as s } from "@party-stack/ontology-spec";
import { and, eq, lte, now, queryBuilder } from "@party-stack/ontology-spec/query";
import { expect, test } from "vite-plus/test";
import { moduleObjects } from "./objects.js";
import { buildModule, decodeRelease, encodeRelease, verifyRelease, verifyGraph, build } from "./index.js";

const workflowAction = componentAction(
    { name: "test" },
    (ir, fields, run) => lowerProgram(ir, buildProgram(ir, fields, run)),
    { receipt: "runId" }
);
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
        verify: s.actionType({
            parameters: { ticket: s.string() },
            returnType: s.struct({ runId: s.string() }),
        }),
        process: s.actionType({
            parameters: { ticket: s.string() },
            returnType: s.struct({ runId: s.string() }),
        }),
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

test("a shared authority preserves every managed occurrence across local object groups", () => {
    const [first] = queue.objects.Automation;
    const second = { ...first, id: "dispatch-more" };
    const tasks = implementation({
        ontology,
        objects: [{ values: queue.objects }, { values: { Automation: [second] } }],
    });
    const combined = owned(compose({ id: "workspace", imports: { tasks } }));
    const [release] = Object.values(build(combined).releases);
    const { manifest } = release!;
    expect(moduleObjects(manifest).map((object) => object.key)).toEqual(["dispatch", "dispatch-more"]);
    expect(
        buildModule({
            ontology: combined.ontology,
            components: combined.components,
            objects: { Automation: [first, second] },
        }).id
    ).toBe(release!.id);
    const duplicate = implementation({
        ontology,
        objects: [{ values: queue.objects }, { values: queue.objects }],
    });
    expect(() => build(owned(compose({ id: "workspace", imports: { duplicate } })))).toThrow(
        /unique.*primary key/i
    );
});

test("two implementations can provision one external ontology with distinct subscription owners", () => {
    const monitor = s.ontology({
        id: "provider",
        objectTypes: {
            Monitor: s.objectType({
                primaryKey: "id",
                properties: { id: s.string(), work: s.subscription() },
            }),
        },
    });
    const schedule = (actionType: string, id: string) => ({
        id,
        work: onSchedule({ every: { minutes: 10 } }, { actionType }),
    });
    const cleaner = implementation({
        ontology: s.ontology({ id: "cleaner", actionTypes: { clean: s.actionType({ parameters: {} }) } }),
        objects: [{ ontology: monitor, values: { Monitor: [schedule("clean", "reap")] } }],
    });
    const writer = (id: string, contract: typeof monitor = monitor) =>
        implementation({
            ontology: s.ontology({ id: "writer", actionTypes: { post: s.actionType({ parameters: {} }) } }),
            objects: [{ ontology: contract, values: { Monitor: [schedule("post", id)] } }],
        });
    const compile = (job: ReturnType<typeof writer>) =>
        Object.values(build(owned(compose({ id: "team", imports: { cleaner, job } }))).releases)[0]!;
    const release = compile(writer("send", { ...monitor }));
    const { manifest } = decodeRelease(encodeRelease(release), release.id);
    expect(moduleObjects(manifest)).toMatchObject([
        { target: { id: "provider" }, key: "reap", subscriptions: { work: { actionType: "clean" } } },
        { target: { id: "provider" }, key: "send", subscriptions: { work: { actionType: "post" } } },
    ]);
    expect(() => compile(writer("reap"))).toThrow(/unique.*primary key/i);
    expect(() => compile(writer("send", { ...monitor, objectTypes: [] }))).toThrow(/conflicting/i);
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
                component: workflowAction,
                run: ({ query, parameters, applyAction, waitFor, sleep }) => {
                    applyAction("assign", parameters);
                    sleep(100);
                    waitFor(
                        query
                            .from({ t: "Ticket" })
                            .where(({ t }) => eq(t.id, parameters.ticket))
                            .select(({ t }) => ({ id: t.id })),
                        { timeoutMs: 5_000 }
                    );
                    applyAction("archive", parameters);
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
    if (binding.kind !== "component") throw new Error("Missing workflow implementation.");
    expect(Object.keys(copy.artifacts).sort()).toEqual([binding.artifact, binding.component].sort());
    expect(moduleObjects(copy.manifest)[0]?.subscriptions.subscription).toMatchObject({
        kind: "onEnter",
        actionType: "process",
    });
    expect(release.id).not.toEqual(buildModule(queue).id);
    const entry = definition.actions.process;
    expect(() =>
        buildModule({
            ontology,
            actions: { process: { ...entry, delivery: { ...entry.delivery, receivers: {} } } },
        })
    ).toThrow(/receivers/);
    expect(() => buildModule({ ontology, actions: { assign: entry } })).toThrow(/receipt/);
    expect(() =>
        verifyRelease({ ...copy, artifacts: { ...copy.artifacts, [binding.component]: "{}" } })
    ).toThrow(/artifact/);
    expect(() => verifyRelease({ ...copy, artifacts: { [binding.artifact]: "{}" } })).toThrow(/artifact/);
});

test("durable submissions cannot recurse through applyAction or through a selected batch", () => {
    const verify = implementation({
        ontology,
        actions: {
            verify: {
                component: workflowAction,
                run: ({ parameters, applyAction }) => {
                    applyAction("process", parameters);
                },
            },
        },
    });
    const process = implementation({
        ontology,
        actions: {
            process: {
                component: workflowAction,
                run: ({ forEach }) => {
                    forEach(pending, { actionType: "verify" });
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
