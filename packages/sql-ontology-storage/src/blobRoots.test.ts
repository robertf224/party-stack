import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { makeBlobStorage } from "@party-stack/ontology-storage/blobs";
import { Effect, Result } from "effect";
import { expect, test } from "vitest";
import { make } from "./tables.js";

test("SQLite checks remaining identity and byte roots across multiple pages and rolls changes back", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const tables = yield* make({ maxParameters: 900 });
            const storage = yield* makeBlobStorage({
                namespace: "pages",
                tables,
                bytes: {
                    read: () => Effect.die("unexpected read"),
                    write: () => Effect.die("unexpected write"),
                    delete: () => Effect.die("unexpected delete"),
                },
            });
            const page = Array.from({ length: 260 }, (_, i) => ({
                owner: "row-" + i,
                group: "list",
                ids: ["shared", "id-" + i],
            }));
            const pins = page
                .filter((_, i) => i % 3 !== 0)
                .map(({ owner, ids }, i) => ({
                    owner: "other-" + owner,
                    group: "pinned",
                    bytes: i % 2 === 0,
                    ids,
                }));
            yield* tables.transaction((tx) => storage.in(tx).retainMany([...page, ...pins]));
            const release = tables.transaction((tx) => storage.in(tx).releaseGroup("list"));
            const aborted = yield* Effect.result(
                tables.transaction((tx) =>
                    storage
                        .in(tx)
                        .releaseGroup("list")
                        .pipe(Effect.andThen(Effect.fail("rollback")))
                )
            );
            expect(aborted).toEqual(Result.fail("rollback"));
            expect((yield* storage.records()).every(({ value }) => value.bytesRetained)).toBe(true);
            yield* release;
            const records = yield* storage.records();
            expect(records.length).toBe(261);
            for (const { value } of records) {
                const references = pins.filter((p) => p.ids.includes(value.id));
                expect(value.unreferencedAt === undefined).toBe(references.length > 0);
                expect(value.bytesRetained).toBe(references.some((p) => p.bytes));
            }
            yield* tables.transaction((tx) => storage.in(tx).releaseGroup("pinned"));
            expect(
                (yield* storage.records()).every(
                    ({ value }) => value.unreferencedAt !== undefined && !value.bytesRetained
                )
            ).toBe(true);
        }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" })), Effect.scoped)
    );
});
