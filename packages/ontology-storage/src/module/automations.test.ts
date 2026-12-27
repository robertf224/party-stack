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
