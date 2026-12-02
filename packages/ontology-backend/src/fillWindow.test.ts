import { o, type OntologyIR } from "@party-stack/ontology-spec";
import { cursorOf, eq, evaluateQuery, field } from "@party-stack/ontology-storage";
import { Effect } from "effect";
import { expect, test } from "vitest";
import { makeOntologyBackend } from "./query.js";
import { compileObjectSubset, objectSubset, resolveSubsetSnapshot } from "./subset.js";
import type { Query, Row } from "@party-stack/ontology-storage";

const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    actionTypes: [],
    queryFunctionTypes: [],
    objectTypes: [
        {
            name: "Task",
            displayName: "Task",
            pluralDisplayName: "Tasks",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "Id", type: o.string({}) },
                { name: "rank", displayName: "Rank", type: o.integer({}) },
            ],
        },
    ],
};
const rows: Row<Record<string, unknown>>[] = Array.from({ length: 1000 }, (_, index) => ({
    key: `t${String(index).padStart(4, "0")}`,
    value: { id: `t${String(index).padStart(4, "0")}`, rank: index % 10 },
}));

// A provider that cannot apply the request's filter: it answers with the first rows of every
// object in the request's order, as far as the window, and says how far it read.
function looseProvider() {
    const requests: Query[] = [];
    const backend = makeOntologyBackend({
        ir,
        name: "loose",
        sourceId: "loose",
        supportsIdempotency: false,
        loadSubset: (request) =>
            compileObjectSubset(ir, request).pipe(
                Effect.map(({ query = {} }) => {
                    requests.push(query);
                    const ordered = evaluateQuery(rows, { orderBy: query.orderBy, after: query.after });
                    const page = ordered.slice(0, query.limit);
                    const more = page.length < ordered.length;
                    return {
                        rows: page,
                        complete: true,
                        ...(more
                            ? { scannedThrough: cursorOf(page.at(-1)!, { orderBy: query.orderBy }) }
                            : {}),
                    };
                })
            ),
        applyAction: () => Effect.die("unused"),
        queryFunction: () => Effect.die("unused"),
    });
    return { backend, requests };
}

test("a window answered from a looser filter is filled from where the provider stopped", async () => {
    const { backend, requests } = looseProvider();
    const request = objectSubset("Task", {
        where: eq(field("rank"), 3),
        orderBy: [{ field: field("id") }],
        limit: 20,
    });
    const snapshot = await Effect.runPromise(backend.loadSubset(request));
    expect(snapshot.scannedThrough).toBeUndefined();
    const resolved = await Effect.runPromise(resolveSubsetSnapshot(ir, request, snapshot));
    expect(resolved.snapshot.rows.map((row) => row.key)).toEqual(
        evaluateQuery(rows, {
            where: eq(field("rank"), 3),
            orderBy: [{ field: field("id") }],
            limit: 20,
        }).map((row) => row.key)
    );
    // One in ten rows matches: 20, then 40, 80 and 160 more rows, each from the last one read.
    expect(requests.map((query) => query.limit)).toEqual([20, 40, 80, 160]);
    expect(requests.slice(1).every((query) => query.after !== undefined)).toBe(true);
    expect(snapshot.fetchedRows).toBe(300);
});

test("a source that runs out ends the window with every match it has", async () => {
    const { backend, requests } = looseProvider();
    const request = objectSubset("Task", {
        where: eq(field("rank"), 3),
        orderBy: [{ field: field("id") }],
        limit: 500,
    });
    const resolved = await Effect.runPromise(
        backend
            .loadSubset(request)
            .pipe(Effect.flatMap((snapshot) => resolveSubsetSnapshot(ir, request, snapshot)))
    );
    expect(resolved.snapshot.rows).toHaveLength(100);
    expect(requests.at(-1)?.after).toBeDefined();
});
