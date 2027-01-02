import { it } from "@effect/vitest";
import { objectExecutor, makeOntologyBackend } from "@party-stack/ontology-backend";
import { compileObjectSubset } from "@party-stack/ontology-backend/subset";
import { Type, type OntologyIR } from "@party-stack/ontology-spec";
import { eq, evaluateQuery, field } from "@party-stack/ontology-storage";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Effect } from "effect";
import { expect } from "vitest";
import { makeReplica } from "./testing.js";
import type { CompiledSubset } from "@party-stack/ontology-backend/subset";

// A live query that comes back short asks again for a wider window of the same filter and
// order. When both windows are due in one sync pass (a refresh), the wider one loads first and
// the narrower waits for it and is answered by it: one fetch, not two.

const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    actionTypes: [],
    functions: [],
    objectTypes: [
        {
            name: "Item",
            displayName: "Item",
            pluralDisplayName: "Items",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "ID", type: Type.string({}) },
                { name: "group", displayName: "Group", type: Type.string({}) },
            ],
        },
    ],
};
const truth = [..."aabab"].map((group, index) => ({ key: `i${index}`, value: { id: `i${index}`, group } }));
const window = (limit: number): CompiledSubset => ({
    objectType: "Item",
    query: { where: eq(field("group"), "a"), orderBy: [{ field: field("id"), direction: "asc" }], limit },
});

it.live("windows of one filter and order due together make one fetch, the widest", () =>
    Effect.scoped(
        Effect.gen(function* () {
            const requests: (number | undefined)[] = [];
            const replica = yield* makeReplica({
                namespace: "due-windows",
                ir,
                tables: yield* Memory.make(),
                execute: () => Effect.void,
                backend: makeOntologyBackend({
                    ir,
                    name: "upstream",
                    sourceId: "upstream",
                    supportsIdempotency: false,
                    applyAction: () => Effect.die("Unexpected action"),
                    executeFunction: () => Effect.void,
                    execute: objectExecutor((request) =>
                        Effect.map(compileObjectSubset(ir, request), (subset) => {
                            requests.push(subset.query?.limit);
                            return { complete: true, rows: evaluateQuery(truth, subset.query ?? {}) };
                        })
                    ),
                }),
            });
            const narrow = window(101);
            const wide = window(202);
            yield* replica.demand(narrow);
            yield* replica.demand(wide);
            yield* Effect.all([replica.syncSubset(narrow), replica.syncSubset(wide)], { concurrency: 2 });
            // Both windows are due again at once: a refresh.
            requests.length = 0;
            yield* replica.invalidate(["Item"]);
            yield* Effect.all([replica.syncSubset(narrow), replica.syncSubset(wide)], { concurrency: 2 });
            expect(requests).toHaveLength(1);
            expect(requests[0]).toBeGreaterThanOrEqual(202);
            const rows = yield* replica.loadSubset("Item", narrow.query);
            expect(rows.map((row) => row.key)).toEqual(["i0", "i1", "i3"]);
        })
    )
);
