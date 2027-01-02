import {
    privateAction,
    recordExpression,
    Expression,
    type RecordExpression,
} from "@party-stack/ontology-spec";
import {
    compose,
    implementOntology,
    onEnter,
    onSchedule,
    owned,
    schema as s,
} from "@party-stack/ontology-spec";
import { and, eq, lte, now, queryBuilder, compileQuery } from "@party-stack/ontology-spec/query";
import * as q from "@party-stack/ontology-spec/query/ir";
import { expect, test } from "vite-plus/test";
import { decodeValue } from "../storage/values.js";
import { moduleObjects } from "./objects.js";
import { buildModule, decodeRelease, encodeRelease, verifyRelease, verifyGraph, build } from "./index.js";

const message = (actionType: string, parameters: RecordExpression) =>
    recordExpression({ subscription: recordExpression({ actionType: q.literal(actionType), parameters }) });
const ticket = recordExpression({ ticket: q.input("ticket") });
const submit = (action: string) => ({
    kind: "applyAction" as const,
    action,
    parameters: ticket,
});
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
const queue = implementOntology(ontology, {
    objects: {
        Automation: [
            { id: "dispatch", subscription: onEnter(pending, { key: "ticket", actionType: "assign" }) },
        ],
    },
});

test("a portable rule changes a release independently of its schema and survives graph packaging", () => {
    const release = buildModule(queue);
    const implicit = implementOntology(ontology, {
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
    const tasks = implementOntology(ontology, {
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
    const duplicate = implementOntology(ontology, {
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
    const cleaner = implementOntology(
        s.ontology({ id: "cleaner", actionTypes: { clean: s.actionType({ parameters: {} }) } }),
        {
            objects: [{ ontology: monitor, values: { Monitor: [schedule("clean", "reap")] } }],
        }
    );
    const writer = (id: string, contract: typeof monitor = monitor) =>
        implementOntology(
            s.ontology({ id: "writer", actionTypes: { post: s.actionType({ parameters: {} }) } }),
            {
                objects: [{ ontology: contract, values: { Monitor: [schedule("post", id)] } }],
            }
        );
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
    implementOntology(ontology, {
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
    implementOntology(ontology, {
        // @ts-expect-error Invalid schedule action.
        objects: {
            Automation: [{ id: "unknown", subscription: onSchedule(timer, { actionType: "unknown" }) }],
        },
    });
    implementOntology(ontology, {
        // @ts-expect-error Missing enabled.
        objects: {
            Automation: [{ id: "missing", subscription: onSchedule(timer, { actionType: "toggle" }) }],
        },
    });
    const invalid = onSchedule(timer, { actionType: "toggle", parameters: { enabled: 1 } });
    implementOntology(ontology, {
        // @ts-expect-error Incorrect action parameter type.
        objects: { Automation: [{ id: "invalid", subscription: invalid }] },
    });
    // @ts-expect-error The key must be present on the selected row.
    onEnter(pending, { key: "absent", actionType: "archive" });
    const unknown = onEnter(pending, { key: "ticket", actionType: "close" });
    implementOntology(ontology, {
        // @ts-expect-error The action does not exist.
        objects: { Automation: [{ id: "unknown", subscription: unknown }] },
    });
    const toggle = onEnter(pending, { key: "ticket", actionType: "toggle" });
    implementOntology(ontology, {
        // @ts-expect-error The action needs an enabled parameter.
        objects: { Automation: [{ id: "toggle", subscription: toggle }] },
    });
}

test("a public action packages private delivery handlers and their result messages", () => {
    const definition = implementOntology(ontology, {
        actionTypes: {
            process: privateAction(
                { name: "test" },
                (_, parameters) => ({
                    parameters,
                    start: message("assignTicket", ticket),
                    actions: {
                        assignTicket: {
                            parameters,
                            request: submit("assign"),
                            onResult: message("delay", ticket),
                        },
                        delay: {
                            parameters,
                            request: { kind: "waitFor", afterMs: q.literal(100) },
                            onResult: message("check", ticket),
                        },
                        check: {
                            parameters,
                            request: {
                                kind: "waitFor",
                                query: {
                                    select: [
                                        q.sub("tickets", {
                                            from: { source: { objectType: "Ticket" }, binding: "t" },
                                            where: q.eq(q.field("t", "id"), q.input("ticket")),
                                            select: [q.selectField("id", q.field("t", "id"))],
                                        }),
                                    ],
                                },
                                afterMs: q.literal(5_000),
                            },
                            onResult: message("archiveTicket", ticket),
                            onTimeout: recordExpression({}),
                        },
                        archiveTicket: {
                            parameters,
                            request: submit("archive"),
                            onResult: recordExpression({}),
                        },
                    },
                }),
                { receipt: "runId" }
            ),
        },
        objects: {
            Automation: [{ id: "dispatch", subscription: onEnter(pending, { actionType: "process" }) }],
        },
    });
    const release = buildModule(definition);
    const copy = decodeRelease(encodeRelease(release), release.id);
    const binding = copy.manifest.implementation.actionTypes!.process!;
    if (binding.kind !== "private") throw new Error("Missing private action implementation.");
    const packaged = decodeValue(copy.artifacts[binding.artifact] as string);
    expect(packaged).toEqual({ handlers: definition.actionTypes.process.handlers, receipt: "runId" });
    expect(packaged).not.toHaveProperty("program");
    expect(Object.keys(copy.artifacts).sort()).toEqual([binding.artifact, binding.activity].sort());
    expect(moduleObjects(copy.manifest)[0]?.subscriptions.subscription).toMatchObject({
        kind: "onEnter",
        actionType: "process",
    });
    expect(release.id).not.toEqual(buildModule(queue).id);
    const entry = definition.actionTypes.process;
    expect(() =>
        buildModule({
            ontology,
            actionTypes: { process: { ...entry, handlers: { ...entry.handlers, actions: {} } } },
        })
    ).toThrow(/private actions/);
    expect(() => buildModule({ ontology, actionTypes: { assign: entry } })).toThrow(/receipt/);
    expect(() =>
        verifyRelease({ ...copy, artifacts: { ...copy.artifacts, [binding.activity]: "{}" } })
    ).toThrow(/artifact/);
    expect(() => verifyRelease({ ...copy, artifacts: { [binding.artifact]: "{}" } })).toThrow(/artifact/);
});

test("private handlers cannot recursively submit public actions, including after a snapshot", () => {
    const verify = implementOntology(ontology, {
        actionTypes: {
            verify: privateAction(
                { name: "test" },
                (_, parameters) => ({
                    parameters,
                    start: message("send", ticket),
                    actions: {
                        send: { parameters, request: submit("process"), onResult: recordExpression({}) },
                    },
                }),
                { receipt: "runId" }
            ),
        },
    });
    const process = implementOntology(ontology, {
        actionTypes: {
            process: privateAction(
                { name: "test" },
                (_, parameters) => ({
                    parameters,
                    start: message("select", recordExpression({})),
                    actions: {
                        select: {
                            parameters: [],
                            request: {
                                kind: "snapshot",
                                query: compileQuery(pending).document,
                                key: "ticket",
                            },
                            save: "tickets",
                            onResult: q.caseExpression({
                                branches: [
                                    {
                                        condition: q.gt(q.length(q.input("tickets")), q.literal(0)),
                                        result: message(
                                            "forward",
                                            recordExpression({
                                                ticket: Expression.getAt({
                                                    source: q.elementAt(q.input("tickets"), q.literal(0)),
                                                    path: ["ticket"],
                                                }),
                                            })
                                        ),
                                    },
                                ],
                                else: recordExpression({}),
                            }),
                        },
                        forward: { parameters, request: submit("verify"), onResult: recordExpression({}) },
                    },
                }),
                { receipt: "runId" }
            ),
        },
    });
    expect(() => buildModule(process)).not.toThrow();
    expect(() => buildModule(verify)).not.toThrow();
    expect(() =>
        buildModule({ ...verify, actionTypes: { ...verify.actionTypes, ...process.actionTypes } })
    ).toThrow(/Recursive durable/);
    expect(() => buildModule({ ...verify, actionTypes: { process: verify.actionTypes.verify } })).toThrow(
        /Recursive durable/
    );
});
