import { field } from "@party-stack/ontology-storage";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { deleteVisible, loadVisible, overlay, putVisible } from "@party-stack/ontology-storage/overlay";
import { applyQuery, cursorOf, Table } from "@party-stack/ontology-storage/tables";
import { Effect } from "effect";
import { expect, test } from "vitest";
import { putIncomingBaseRows } from "./incoming.js";
import type { Key, Query, Row } from "@party-stack/ontology-storage";

const ordered = (direction: "asc" | "desc" = "asc"): Query => ({
    orderBy: [
        { field: field("rank"), direction },
        { field: field("id"), nulls: "first" },
    ],
    offset: 2,
    limit: 7,
});

test("replica installation rejects mismatched string and numeric stored keys before making them queryable", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const base = Table.make<Record<string, unknown>>({ name: "validated-pk", keyField: "id" });
            const view = overlay(base, { name: "validated-pk-own" });
            for (const key of ["a", "", -12, 0, 1.5]) {
                const error = yield* tables
                    .transaction((tx) =>
                        putIncomingBaseRows(
                            tx,
                            view,
                            "id",
                            [],
                            [{ key, value: { id: typeof key === "string" ? 1 : "different", rank: 1 } }]
                        )
                    )
                    .pipe(Effect.flip);
                expect(error).toMatchObject({ kind: "InvalidResponse" });
                expect(yield* tables.query(base)).toEqual([]);
            }
        })
    );
});

test("base key normalization preserves overlay predictions, deletes and full original cursor semantics", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const base = Table.make<Record<string, unknown>>({ name: "overlay-pk", keyField: "id" });
            const view = overlay(base, { name: "overlay-pk-own" });
            const rows: Row<Record<string, unknown>>[] = Array.from({ length: 400 }, (_, n) => ({
                key: n % 3 ? `id-${String(n).padStart(4, "0")}` : n - 200,
                value: { id: n % 3 ? `id-${String(n).padStart(4, "0")}` : n - 200, rank: n >> 2 },
            }));
            yield* tables.transaction((tx) =>
                Effect.gen(function* () {
                    yield* tx.ensureIndex(base, { name: "rank", field: field("rank") });
                    yield* putIncomingBaseRows(tx, view, "id", [], rows);
                })
            );
            const held = yield* tables.query(base);
            yield* tables.transaction((tx) =>
                Effect.gen(function* () {
                    yield* deleteVisible(tx, view, rows[396]!.key);
                    yield* putVisible(tx, view, rows[395]!.key, { ...rows[395]!.value, rank: 999 });
                    yield* putVisible(tx, view, "new", { id: "new", rank: 99 });
                    const visible = rows
                        .filter((row) => row.key !== rows[396]!.key && row.key !== rows[395]!.key)
                        .concat([
                            { key: rows[395]!.key, value: { ...rows[395]!.value, rank: 999 } },
                            { key: "new", value: { id: "new", rank: 99 } },
                        ]);
                    for (const direction of ["asc", "desc"] as const) {
                        const query = ordered(direction);
                        for (const scan of [
                            query,
                            { ...query, after: cursorOf(visible[350]!, query) },
                            { ...query, after: { values: [99, "mismatch"], key: "other" } },
                        ]) {
                            expect(yield* loadVisible(tx, view, scan)).toEqual(applyQuery(visible, scan));
                        }
                    }
                })
            );
            expect(held).toEqual(applyQuery(rows));
            expect(yield* tables.query(base)).toEqual(held);
        })
    );
});
