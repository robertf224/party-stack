import { it } from "@effect/vitest";
import { Arbitrary, Deferred, Effect, Exit, Fiber, Schema } from "effect";
import { expect, test } from "vitest";
import { keyCode } from "../query/evaluate.js";
import {
    Table,
    afterCommit,
    beforeCommit,
    beforeCommitBatch,
    contains,
    eq,
    field,
    gte,
    ilike,
    type Key,
} from "../table-api.js";
import * as Memory from "./tables.js";
import type { Transaction } from "../tables.js";

interface Value {
    readonly rank: number;
    readonly group: number;
    readonly tags: readonly string[];
}
const initial = Array.from({ length: 260 }, (_, n) => ({
    key: n % 3 ? `key-${n}` : n,
    value: { rank: n, group: n % 7, tags: [`tag-${n % 11}`, `tag-${n % 13}`, `tag-${n % 11}`] },
}));
const sort = (rows: ReadonlyMap<Key, Value>) =>
    [...rows]
        .map(([key, value]) => ({ key, value }))
        .sort((a, b) => (keyCode(a.key) < keyCode(b.key) ? -1 : keyCode(a.key) > keyCode(b.key) ? 1 : 0));
const setup = Effect.fnUntraced(function* (unique = false) {
    const tables = yield* Memory.make();
    const table = Table.make<Value>({ name: "cow-rows" });
    for (const name of ["rank", "group"])
        yield* tables.ensureIndex(table, { name, field: field(name), unique: name === "rank" && unique });
    yield* tables.ensureIndex(table, { name: "tags", field: field("tags"), multiEntry: true });
    yield* tables.putMany(table, initial);
    return { tables, table };
});

test("batched reads preserve duplicates and batched removals update every index atomically", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const table = Table.make<{ label: string; tags: string[] }>({ name: "batch" });
            yield* tables.ensureIndex(table, { name: "label", field: field("label"), unique: true });
            yield* tables.ensureIndex(table, { name: "tags", field: field("tags"), multiEntry: true });
            const rows = [1, "1", "other"].map((key, i) => ({
                key,
                value: { label: `Value-${i}`, tags: ["shared", `tag-${i}`] },
            }));
            yield* tables.putMany(table, rows);
            expect(yield* tables.getMany(table, ["1", 1, "gone", 1])).toEqual([rows[1], rows[0], rows[0]]);
            const remove = tables.transaction((tx) =>
                Effect.gen(function* () {
                    yield* tx.deleteMany!(table, [1, "gone", "other", 1]);
                    expect(yield* tx.keys(table)).toEqual(["1"]);
                    expect(yield* tx.query(table, { where: contains(field("tags"), "shared") })).toEqual([
                        rows[1],
                    ]);
                    expect(yield* tx.query(table, { where: ilike(field("label"), "val%") })).toEqual([
                        rows[1],
                    ]);
                    yield* tx.put(table, "replacement", rows[0]!.value);
                    expect(yield* tx.query(table, { where: eq(field("label"), "Value-0") })).toEqual([
                        { key: "replacement", value: rows[0]!.value },
                    ]);
                    return yield* Effect.fail("abort");
                })
            );
            expect(yield* Effect.flip(remove)).toBe("abort");
            expect(yield* tables.query(table, { where: ilike(field("label"), "val%") })).toEqual(rows);
            expect(yield* tables.query(table, { where: contains(field("tags"), "shared") })).toEqual(rows);
        })
    );
});

test("a batch validates all keys and respects transaction and table boundaries", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const { tables, table } = yield* setup();
            const mismatch = Table.make<Value>({ name: table.name, version: table.version + 1 });
            let closed: Transaction | undefined;
            yield* tables.transaction((tx) =>
                Effect.gen(function* () {
                    closed = tx;
                    const invalid = yield* Effect.flip(tx.deleteMany!(table, [0, Number.NaN]));
                    expect(invalid.reason).toMatchObject({ _tag: "QueryError" });
                    const outdated = yield* Effect.flip(tx.deleteMany!(mismatch, [0]));
                    expect(outdated.reason).toMatchObject({ _tag: "SchemaMismatch" });
                    expect(yield* tx.get(table, 0)).toEqual(initial[0]!.value);
                    yield* tx.deleteMany!(
                        table,
                        initial.slice(0, 200).map((row) => row.key)
                    );
                })
            );
            expect(yield* tables.query(table)).toEqual(
                sort(new Map(initial.slice(200).map((row) => [row.key, row.value])))
            );
            const error = yield* Effect.flip(closed!.deleteMany!(table, []));
            expect(error.reason).toMatchObject({ _tag: "TransactionError", kind: "Closed" });
        })
    );
});

test("failed transactions discard row, ordered-index and reverse-entry roots together", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const { tables, table } = yield* setup();
            const before = yield* tables.query(table);
            const failed = yield* Effect.exit(
                tables.transaction((tx) =>
                    Effect.gen(function* () {
                        for (const row of initial.slice(0, 200)) yield* tx.delete(table, row.key);
                        yield* tx.put(table, "new", { rank: -1, group: -1, tags: ["new", "new"] });
                        return yield* Effect.fail("abort after index merges");
                    })
                )
            );
            expect(Exit.isFailure(failed)).toBe(true);
            expect(yield* tables.query(table)).toEqual(before);
            expect(yield* tables.query(table, { where: contains(field("tags"), "new") })).toEqual([]);
            expect(yield* tables.query(table, { where: contains(field("tags"), "tag-3") })).toEqual(
                before.filter((row) => row.value.tags.includes("tag-3"))
            );
            yield* tables
                .clear(table)
                .pipe(
                    Effect.andThen(Effect.fail("rollback clear")),
                    (effect) => tables.withTransaction(effect),
                    Effect.exit
                );
            expect(yield* tables.query(table)).toEqual(before);
        })
    );
});

test("caught uniqueness errors preserve successful prefixes without mutating the earlier committed view", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const { tables, table } = yield* setup(true);
            const before = yield* tables.query(table);
            yield* tables.transaction((tx) =>
                Effect.gen(function* () {
                    yield* tx.put(table, "prefix", { rank: 300, group: 8, tags: ["prefix"] });
                    const rejected = yield* Effect.exit(
                        tx.put(table, "conflict", { rank: 0, group: 8, tags: ["rejected"] })
                    );
                    expect(Exit.isFailure(rejected)).toBe(true);
                })
            );
            expect(yield* tables.query(table, { where: contains(field("tags"), "prefix") })).toEqual([
                { key: "prefix", value: { rank: 300, group: 8, tags: ["prefix"] } },
            ]);
            expect(yield* tables.query(table, { where: contains(field("tags"), "rejected") })).toEqual([]);
            expect(before).toEqual(sort(new Map(initial.map((row) => [row.key, row.value]))));
            let closed: Transaction | undefined;
            yield* tables.transaction((tx) =>
                Effect.sync(() => {
                    closed = tx;
                })
            );
            const error = yield* closed!.get(table, 0).pipe(Effect.flip);
            expect(error.reason).toMatchObject({ _tag: "TransactionError", kind: "Closed" });
        })
    );
});

test("interrupting after working-root edits releases the gate and restores the committed view", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const { tables, table } = yield* setup();
                const before = yield* tables.query(table);
                const entered = yield* Deferred.make<void>();
                const writer = yield* Effect.forkChild(
                    tables.transaction((tx) =>
                        Effect.gen(function* () {
                            for (const row of initial.slice(0, 200)) yield* tx.delete(table, row.key);
                            yield* tx.put(table, "interrupted", { rank: -1, group: -1, tags: ["new"] });
                            yield* Deferred.succeed(entered, undefined);
                            return yield* Effect.never;
                        })
                    )
                );
                yield* Deferred.await(entered);
                yield* Fiber.interrupt(writer);
                expect(yield* tables.query(table)).toEqual(before);
                expect(yield* tables.query(table, { where: contains(field("tags"), "new") })).toEqual([]);
            })
        )
    );
});

test("large and duplicate multi-entry memberships match the row oracle through replacement and deletion", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const { tables, table } = yield* setup();
            const oracle = new Map<Key, Value>(initial.map((row) => [row.key, row.value]));
            const tags = Array.from({ length: 2048 }, (_, n) => `large-${n}`);
            const large = { rank: 5000, group: 8, tags: [...tags, tags[0]!, tags.at(-1)!] };
            const neighbor = { rank: 6000, group: 8, tags: ["large-0", "tail", "tail"] };
            yield* tables.putMany(table, [
                { key: "large", value: large },
                { key: "neighbor", value: neighbor },
            ]);
            oracle.set("large", large);
            oracle.set("neighbor", neighbor);
            const check = Effect.fnUntraced(function* () {
                const rows = sort(oracle);
                for (const tag of ["large-0", "large-100", "large-2047", "tail", "absent"])
                    expect(yield* tables.query(table, { where: contains(field("tags"), tag) })).toEqual(
                        rows.filter((row) => row.value.tags.includes(tag))
                    );
            });
            yield* check();
            const replacement = { rank: 5001, group: 8, tags: ["large-100", "large-100", "tail"] };
            yield* tables.put(table, "large", replacement);
            oracle.set("large", replacement);
            yield* check();
            yield* tables.delete(table, "large");
            oracle.delete("large");
            yield* check();
            yield* tables.clear(table);
            expect(yield* tables.query(table, { where: contains(field("tags"), "tail") })).toEqual([]);
        })
    );
});

const generator = Arbitrary.schema(
    Schema.Struct({
        operations: Schema.Array(
            Schema.Struct({
                kind: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 })),
                key: Schema.Int.check(Schema.isBetween({ minimum: -10, maximum: 300 })),
                numericKey: Schema.Boolean,
                rank: Schema.Int.check(Schema.isBetween({ minimum: -30, maximum: 300 })),
                tag: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 14 })),
            })
        ),
        rollback: Schema.Boolean,
        group: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 6 })),
        after: Schema.Int.check(Schema.isBetween({ minimum: -10, maximum: 300 })),
        limit: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 30 })),
        descending: Schema.Boolean,
    })
);
it.effect.prop(
    "transactional row/index edits agree with an independent Map+sort oracle",
    [generator],
    ([input]) =>
        Effect.gen(function* () {
            const { tables, table } = yield* setup();
            const expected = new Map<Key, Value>(initial.map((row) => [row.key, row.value]));
            const operations = input.operations.map((operation) => ({
                ...operation,
                key: operation.numericKey ? operation.key : `key-${operation.key}`,
                page: initial
                    .slice(Math.abs(operation.key), Math.abs(operation.key) + 32)
                    .map((row) => row.key),
                value: {
                    rank: operation.rank,
                    group: Math.abs(operation.rank % 7),
                    tags: [`tag-${operation.tag}`, `tag-${operation.tag}`, `tag-${(operation.tag + 1) % 15}`],
                },
            }));
            yield* tables
                .transaction((tx) =>
                    Effect.gen(function* () {
                        for (const operation of operations) {
                            if (operation.kind === 0) yield* tx.put(table, operation.key, operation.value);
                            else if (operation.kind === 1) yield* tx.delete(table, operation.key);
                            else if (operation.kind === 2) yield* tx.deleteMany!(table, operation.page);
                            else yield* tx.clear(table);
                        }
                        if (input.rollback) return yield* Effect.fail("generated rollback");
                    })
                )
                .pipe(Effect.exit);
            if (!input.rollback)
                for (const operation of operations) {
                    if (operation.kind === 0) expected.set(operation.key, operation.value);
                    else if (operation.kind === 1) expected.delete(operation.key);
                    else if (operation.kind === 2) {
                        for (const key of operation.page) expected.delete(key);
                    } else expected.clear();
                }
            const rows = sort(expected);
            expect(yield* tables.query(table)).toEqual(rows);
            expect(yield* tables.keys(table, { after: input.after, limit: input.limit })).toEqual(
                rows
                    .filter((row) => keyCode(row.key) > keyCode(input.after))
                    .slice(0, input.limit)
                    .map((row) => row.key)
            );
            expect(
                yield* tables.query(table, { where: eq(field("group"), input.group), limit: input.limit })
            ).toEqual(rows.filter((row) => row.value.group === input.group).slice(0, input.limit));
            for (const tag of ["tag-0", "tag-7", "tag-14"])
                expect(yield* tables.query(table, { where: contains(field("tags"), tag) })).toEqual(
                    rows.filter((row) => row.value.tags.includes(tag))
                );
            const ranked = rows
                .filter((row) => row.value.rank >= 0)
                .sort(
                    (a, b) =>
                        (input.descending ? b.value.rank - a.value.rank : a.value.rank - b.value.rank) ||
                        (keyCode(a.key) < keyCode(b.key) ? -1 : keyCode(a.key) > keyCode(b.key) ? 1 : 0)
                );
            expect(
                yield* tables.query(table, {
                    where: gte(field("rank"), 0),
                    orderBy: [{ field: field("rank"), direction: input.descending ? "desc" : "asc" }],
                    limit: input.limit,
                })
            ).toEqual(ranked.slice(0, input.limit));
        }),
    // Each generated case rebuilds 260 rows and three indexes; keep the full oracle workload on CI.
    { arbitrary: { runs: 100, size: 12, seed: "memory-cow-transactions-v1" }, timeout: 30_000 }
);

test("commit notifications coalesce, read committed rows outside the transaction and skip rollback", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const counter = Table.make<number>({ name: "counter" });
            const seen: (number | undefined)[] = [];
            const notify = tables
                .read((tx) => tx.get(counter, "n"))
                .pipe(
                    Effect.tap((n) =>
                        Effect.sync(() => {
                            seen.push(n);
                        })
                    ),
                    Effect.orDie,
                    Effect.asVoid
                );
            yield* afterCommit(tables, notify);
            const write = (n: number) =>
                Effect.gen(function* () {
                    yield* tables.put(counter, "n", n);
                    yield* afterCommit(tables, notify);
                    yield* afterCommit(tables, notify);
                    expect(seen).toEqual([undefined]);
                });
            yield* Effect.flip(tables.withTransaction(write(1).pipe(Effect.andThen(Effect.fail("abort")))));
            yield* tables.withTransaction(write(2));
            expect(seen).toEqual([undefined, 2]);
        })
    );
});

test("commit participants see final writes, compose with notifications and abort together", () =>
    Effect.runPromise(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const other = yield* Memory.make();
            const rows = Table.make<number>({ name: "participants" });
            const seen: number[] = [];
            const prepare = Effect.gen(function* () {
                const value = yield* tables.get(rows, "source");
                yield* tables.put(rows, "copy", value!);
                yield* afterCommit(
                    tables,
                    Effect.sync(() => {
                        seen.push(value!);
                    })
                );
            });
            expect(yield* beforeCommit(tables, prepare)).toBe(false);
            expect(yield* tables.read(() => beforeCommit(tables, prepare))).toBe(false);
            const edit = (n: number) =>
                Effect.gen(function* () {
                    expect(yield* beforeCommit(other, prepare)).toBe(false);
                    expect(yield* beforeCommit(tables, prepare)).toBe(true);
                    yield* beforeCommit(tables, prepare);
                    yield* tables.put(rows, "source", n);
                });
            yield* tables.withTransaction(edit(1));
            yield* Effect.flip(
                tables.withTransaction(
                    edit(2).pipe(Effect.andThen(beforeCommit(tables, Effect.fail("stop"))))
                )
            );
            expect(yield* tables.get(rows, "copy")).toEqual(1);
            expect(yield* tables.get(rows, "source")).toEqual(1);
            expect(seen).toEqual([1]);
        })
    ));

test("joined writers prepare one batch per transaction with rollback and no cross-attempt leakage", () =>
    Effect.runPromise(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const other = yield* Memory.make();
            const rows = Table.make<number[]>({ name: "batches" });
            const seen: number[][] = [];
            const enroll = beforeCommitBatch<number>(tables, (items) =>
                Effect.gen(function* () {
                    const batch = [...items].sort((a, b) => a - b);
                    seen.push(batch);
                    yield* tables.put(rows, "saved", batch);
                    if (batch.includes(0)) yield* Effect.fail("reject batch");
                })
            );
            expect(yield* enroll(-1)).toBe(false);
            expect(yield* tables.read(() => enroll(-2))).toBe(false);
            expect(yield* other.transaction(() => enroll(-3))).toBe(false);
            const send = (...values: number[]) =>
                tables.transaction(() => Effect.forEach(values, enroll, { concurrency: "unbounded" }));
            expect(yield* send(1, 3, 2)).toEqual([true, true, true]);
            expect(yield* Effect.isFailure(send(0, 1))).toBe(true);
            expect(yield* tables.get(rows, "saved")).toEqual([1, 2, 3]);
            yield* Effect.flip(tables.withTransaction(enroll(4).pipe(Effect.andThen(Effect.fail("abort")))));
            yield* send(5);
            expect(seen).toEqual([[1, 2, 3], [0, 1], [5]]);
            expect(yield* tables.get(rows, "saved")).toEqual([5]);
        })
    ));
