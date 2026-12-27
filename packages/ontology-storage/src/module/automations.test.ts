import { module, schema as s } from "@party-stack/ontology-spec";
import { and, eq, lte, now, queryBuilder } from "@party-stack/ontology-spec/query";
import { expect, test } from "vite-plus/test";
import { buildModule, decodeRelease, encodeRelease, verifyRelease, verifyGraph, build } from "./index.js";

const ontology = s.ontology({
    id: "queue",
    objectTypes: {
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
const queue = module({
    ontology,
    automations: ({ onEnter }) => ({
        dispatch: onEnter(pending, { key: "ticket", action: "assign" }),
    }),
});

test("a portable rule changes a release independently of its schema and survives graph packaging", () => {
    const release = buildModule(queue);
    const implicit = module({
        ontology,
        automations: ({ onEnter }) => ({
            dispatch: onEnter(pending, { action: "assign" }),
        }),
    });
    expect(buildModule(implicit).id).toEqual(release.id);
    const plain = buildModule({ ontology });
    expect(release.id).not.toEqual(plain.id);
    expect(release.manifest.revision).toBe(plain.manifest.revision);
    expect(decodeRelease(encodeRelease(release), release.id).manifest.automations).toEqual(queue.automations);
    const graph = verifyGraph(build(queue));
    expect(graph.releases[release.id]?.manifest.automations).toEqual(queue.automations);
    const other = { ...queue.automations.dispatch!, action: "archive" };
    expect(() =>
        verifyRelease({ ...release, manifest: { ...release.manifest, automations: { dispatch: other } } })
    ).toThrow(/identity|release|digest/i);
});

test("release validation rejects a source, key or destination that no longer fits", () => {
    const dispatch = queue.automations.dispatch!;
    if (!dispatch.action) throw new Error("Expected an action automation.");
    for (const invalid of [
        { ...dispatch, query: { select: [] } },
        { ...dispatch, key: "missing" },
        { ...dispatch, action: "toggle" },
        { ...dispatch, action: "dropped" },
    ])
        expect(() => buildModule({ ontology, automations: { dispatch: invalid } })).toThrow(
            /trigger|automation/i
        );
    expect(() => buildModule({ ontology, automations: { " ": dispatch } })).toThrow(/stable name/i);
    const missing = { ...ontology, objectTypes: [] };
    expect(() => buildModule({ ontology: missing, automations: queue.automations })).toThrow(
        /revision|object|automation/i
    );
});

export function typeTests() {
    module({
        ontology,
        automations: ({ onEnter }) => ({
            // @ts-expect-error The key must be present on the selected row.
            wrong: onEnter(pending, { key: "absent", action: "archive" }),
            // @ts-expect-error The action doesn't exist.
            unknown: onEnter(pending, { key: "ticket", action: "close" }),
            // @ts-expect-error The action needs an enabled parameter.
            toggle: onEnter(pending, { key: "ticket", action: "toggle" }),
        }),
    });
}

test("a durable program backs a regular action and ships as one verified artifact", () => {
    const definition = module({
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
        automations: ({ onEnter }) => ({ dispatch: onEnter(pending, { action: "process" }) }),
    });
    const release = buildModule(definition);
    const copy = decodeRelease(encodeRelease(release), release.id);
    const binding = copy.manifest.implementation.actions!.process!;
    expect(binding.kind).toBe("workflow");
    expect(Object.keys(copy.artifacts)).toEqual([binding.artifact]);
    expect(copy.manifest.automations?.dispatch?.action).toBe("process");
    expect(release.id).not.toEqual(buildModule(queue).id);
    const program = definition.actions.process.program;
    expect(() =>
        buildModule({ ontology, actions: { process: { program: { ...program, steps: [] } } } })
    ).toThrow(/steps/);
    expect(() => buildModule({ ontology, actions: { assign: { program } } })).toThrow(/run reference/);
    expect(() => verifyRelease({ ...copy, artifacts: { [binding.artifact]: "{}" } })).toThrow(/artifact/);
});

test("durable submissions cannot recurse through invoke or through a selected batch", () => {
    const verify = module({
        ontology,
        actions: {
            verify: {
                workflow: ({ parameters, invoke }) => {
                    invoke("process", parameters);
                },
            },
        },
    });
    const process = module({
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
