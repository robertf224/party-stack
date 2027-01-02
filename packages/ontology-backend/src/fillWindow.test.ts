import { Type, type OntologyIR } from "@party-stack/ontology-spec";
import { cursorOf, eq, evaluateQuery, field } from "@party-stack/ontology-storage";
import { Effect } from "effect";
import { expect, test } from "vitest";
import { objectExecutor, readObjects, queryData, objectDocument, makeOntologyBackend } from "./query.js";
import { compileObjectSubset, objectSubset, resolveSubsetSnapshot } from "./subset.js";
import type { Query, Row } from "@party-stack/ontology-storage";

const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    actionTypes: [],
    functions: [],
    objectTypes: [
        {
            name: "Task",
            displayName: "Task",
            pluralDisplayName: "Tasks",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "Id", type: Type.string({}) },
                { name: "rank", displayName: "Rank", type: Type.integer({}) },
            ],
        },
    ],
};
const rows: Row<Record<string, unknown>>[] = Array.from({ length: 1000 }, (_, index) => ({
    key: `t${String(index).padStart(4, "0")}`,
    value: { id: `t${String(index).padStart(4, "0")}`, rank: index % 10 },
}));

test("finite budgets keep exact key lookups unpaged but probe a widened scan", async () => {
    for (const widen of [false, true]) {
        const backend = makeOntologyBackend({
            ir,
            name: "keys",
            sourceId: "keys",
            supportsIdempotency: false,
            applyAction: () => Effect.die("unused"),
            executeFunction: () => Effect.die("unused"),
            readLimits: { maxOverfetchFactor: 2, maxUnboundedRows: 10_000 },
            supports: (document) => {
                const root = document.select[0]!;
                return {
                    execute: widen && root.kind === "sub" && root.value.query.where ? "unsupported" : "exact",
                    watch: "unsupported",
                };
            },
            execute: objectExecutor((part) =>
                Effect.sync(() => {
                    expect(part.page?.limit).toBe(widen ? 3 : undefined);
                    expect(!!part.where).toBe(!widen);
                    return { rows: [], complete: true };
                })
            ),
        });
        await Effect.runPromise(
            readObjects(backend, objectSubset("Task", { where: eq(field("id"), "t0001") }))
        );
    }
});

// A provider that cannot apply the request's filter: it answers with the first rows of every
// object in the request's order, as far as the window, and says how far it read.
function looseProvider(underreport = false) {
    const requests: Query[] = [];
    const backend = makeOntologyBackend({
        ir,
        name: "loose",
        sourceId: "loose",
        supportsIdempotency: false,
        execute: objectExecutor((request) =>
            compileObjectSubset(ir, request).pipe(
                Effect.map(({ query = {} }) => {
                    requests.push(query);
                    const ordered = evaluateQuery(rows, { orderBy: query.orderBy, after: query.after });
                    const page = ordered.slice(0, query.limit);
                    const more = page.length < ordered.length;
                    return {
                        rows: page,
                        ...(underreport ? { fetchedRows: 0 } : {}),
                        complete: true,
                        ...(more
                            ? { scannedThrough: cursorOf(page.at(-1)!, { orderBy: query.orderBy }) }
                            : {}),
                    };
                })
            )
        ),
        applyAction: () => Effect.die("unused"),
        executeFunction: () => Effect.die("unused"),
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
    const snapshot = await Effect.runPromise(readObjects(backend, request));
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

test.each([false, true])(
    "candidate pages share one allowance even if counts are understated (%s)",
    async (underreport) => {
        const request = objectSubset("Task", {
            where: eq(field("rank"), 3),
            orderBy: [{ field: field("id") }],
            limit: 5,
        });
        // The fifth match is at index 43. Both document and selection reads have to
        // stop on the same boundary without treating a partial result as complete.
        for (const maxUnboundedRows of [43, 44]) {
            for (const projection of [false, true]) {
                const { backend, requests } = looseProvider(underreport);
                const settings = { readLimits: { maxOverfetchFactor: 9, maxUnboundedRows } };
                const run = projection
                    ? queryData(backend, objectDocument(request), settings).pipe(
                          Effect.map(({ rows }) => (rows as unknown[]).length)
                      )
                    : readObjects(backend, request, settings).pipe(
                          Effect.flatMap((snapshot) => resolveSubsetSnapshot(ir, request, snapshot)),
                          Effect.map((resolved) => resolved.snapshot.rows.length)
                      );
                if (maxUnboundedRows === 43)
                    expect(await Effect.runPromise(Effect.result(run))).toMatchObject({
                        _tag: "Failure",
                        failure: { kind: "NotImplemented", retryable: false },
                    });
                else expect(await Effect.runPromise(run)).toBe(5);
                expect(requests.map((query) => query.limit)).toEqual([5, 10, 20, maxUnboundedRows - 35]);
            }
        }
    }
);

test("a source that runs out ends the window with every match it has", async () => {
    const { backend, requests } = looseProvider();
    const request = objectSubset("Task", {
        where: eq(field("rank"), 3),
        orderBy: [{ field: field("id") }],
        limit: 500,
    });
    const resolved = await Effect.runPromise(
        readObjects(backend, request).pipe(
            Effect.flatMap((snapshot) => resolveSubsetSnapshot(ir, request, snapshot))
        )
    );
    expect(resolved.snapshot.rows).toHaveLength(100);
    expect(requests.at(-1)?.after).toBeDefined();
});

test("a cursor the source cannot apply still starts the window after it, however early reading begins", async () => {
    const orderBy = [{ field: field("id") }];
    const requests: Query[] = [];
    // Reads from the start of the order for one cursor, as for an emoji in Foundry, and answers
    // every other page exactly, without saying that more rows follow.
    const unusable = "t0500";
    const backend = makeOntologyBackend({
        ir,
        name: "cursor",
        sourceId: "cursor",
        supportsIdempotency: false,
        execute: objectExecutor((request) =>
            compileObjectSubset(ir, request).pipe(
                Effect.map(({ query = {} }) => {
                    requests.push(query);
                    const loose = query.after?.key === unusable;
                    const page = evaluateQuery(rows, loose ? { ...query, after: undefined } : query);
                    return {
                        rows: page,
                        complete: true,
                        ...(loose ? { scannedThrough: cursorOf(page.at(-1)!, { orderBy }) } : {}),
                    };
                })
            )
        ),
        applyAction: () => Effect.die("unused"),
        executeFunction: () => Effect.die("unused"),
    });
    const load = async (query: Query) => {
        requests.length = 0;
        const request = objectSubset("Task", query);
        const resolved = await Effect.runPromise(
            readObjects(backend, request).pipe(
                Effect.flatMap((snapshot) => resolveSubsetSnapshot(ir, request, snapshot))
            )
        );
        return resolved.snapshot.rows.map((row) => row.key);
    };
    for (const where of [undefined, eq(field("rank"), 3)])
        for (const limit of [1, 20, 600]) {
            const query = { where, orderBy, after: { values: [unusable], key: unusable }, limit };
            expect(await load(query)).toEqual(evaluateQuery(rows, query).map((row) => row.key));
        }
    // A cursor the source can apply is still one request.
    await load({ orderBy, after: { values: ["t0400"], key: "t0400" }, limit: 20 });
    expect(requests).toHaveLength(1);
});
