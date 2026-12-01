import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { Table, field } from "@party-stack/ontology-storage/tables";
import { Effect } from "effect";
import { expect, test } from "vitest";
import { make } from "./tables.js";

test("SQLite reads many rows in batches, in the order asked, with absent keys left out", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const tables = yield* make();
            const tasks = Table.make<{ id: string; n: number }>({ name: "Task" });
            yield* tables.ensureIndex(tasks, { name: "primaryKey", field: field("id"), unique: true });
            const stored = Array.from({ length: 900 }, (_, n) => ({
                key: `t${n}`,
                value: { id: `t${n}`, n },
            }));
            yield* tables.putMany(tasks, stored);
            // More keys than one statement takes, absent and repeated ones among them.
            const keys = [...stored.map((row) => row.key).reverse(), "missing", "t5"];
            expect(yield* tables.getMany(tasks, keys)).toEqual([
                ...[...stored].reverse(),
                { key: "t5", value: { id: "t5", n: 5 } },
            ]);
            // Rewriting the same rows reads the rows they replace and keeps each unique value its own.
            yield* tables.putMany(
                tasks,
                stored.map((row) => ({ key: row.key, value: { ...row.value, n: row.value.n + 1 } }))
            );
            expect(yield* tables.get(tasks, "t899")).toEqual({ id: "t899", n: 900 });
        }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" })))
    );
});
