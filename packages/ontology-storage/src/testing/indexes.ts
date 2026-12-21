import { Effect, Exit } from "effect";
import { applyQuery } from "../query/evaluate.js";
import { Table, field, where, indexSweep, type Query } from "../table-api.js";
import type { TablesService } from "../tables.js";

const assert = (value: unknown, message: string): void => {
    if (!value) throw new Error(message);
};
interface Employee {
    readonly badge: string;
    readonly desk: string;
    readonly room: string;
    readonly skills: readonly string[];
    readonly teams: readonly string[];
}
const employees: readonly { readonly key: string; readonly value: Employee }[] = [
    { key: "a", value: { badge: "Alpha", desk: "x", room: "y", skills: ["welding"], teams: ["red"] } },
    { key: "b", value: { badge: "beta", desk: "y", room: "x", skills: ["typing"], teams: ["welding"] } },
    { key: "c", value: { badge: "x", desk: "Alpha", room: "beta", skills: [], teams: [] } },
];
const names = (rows: readonly { readonly key: unknown }[]) => rows.map((row) => row.key).join();

/** Index removal: definitions, entries and native structures leave together, so the
 * same name can later index another field without stale entries or constraints. */
export const runIndexRemovalContract = Effect.fnUntraced(function* (tables: TablesService) {
    yield* runAutomaticIndexContract(tables);
    const wide = Array.from({ length: 19 }, (_, i) => {
        const name = "wide-" + i;
        return [name, Table.make<Employee>({ name })] as const;
    });
    const end = wide[18]![1];
    yield* tables.ensureIndex(end, { name: "query:tail", field: field("badge") }, { automatic: true });
    // Each call represents a cold start. A failed pass must preserve
    // both the automatic index and the cursor that will find it again.
    const sweep = () => indexSweep("wide", wide, 0);
    for (let i = 0; i < 2; i++)
        assert(
            (yield* tables.transaction((tx) => sweep()(tx))) === undefined,
            "Index sweep exceeded its table budget."
        );
    yield* Effect.exit(tables.transaction((tx) => Effect.andThen(sweep()(tx), Effect.fail("abort"))));
    assert(
        (yield* tables.transaction((tx) => sweep()(tx)))?.index === "query:tail",
        "Cold starts starved an index near the end of the model."
    );
    const staff = Table.make<Employee>({ name: "index-removal" });
    let rows = [...employees];
    const expect = (query: Query, message: string) =>
        Effect.gen(function* () {
            const actual = yield* tables.query(staff, query);
            assert(names(actual) === names(applyQuery(rows, query)), message);
        });
    yield* tables.putMany(staff, rows);
    yield* tables.ensureIndex(staff, { name: "lookup", field: field("badge"), unique: true });
    yield* tables.ensureIndex(staff, { name: "skills", field: field("skills"), multiEntry: true });
    const listed = yield* tables.read((tx) => tx.indexes(staff));
    assert(
        JSON.stringify(listed.map((index) => index.name).sort()) === JSON.stringify(["lookup", "skills"]),
        "Index listing names every ensured index and hides the schema stamp"
    );
    const lookup = listed.find((index) => index.name === "lookup");
    assert(
        lookup?.unique === true && !lookup.multiEntry && lookup.field.path.join() === "badge",
        "Index listing returns the ensured definition"
    );
    const duplicate = {
        key: "d",
        value: { badge: "Alpha", desk: "Alpha", room: "Alpha", skills: ["typing"], teams: ["red"] },
    };
    assert(
        !(yield* tables.insert(staff, duplicate.key, duplicate.value)),
        "Unique index rejects a duplicate"
    );

    const rolledBack = yield* Effect.exit(
        tables.transaction((tx) =>
            Effect.gen(function* () {
                yield* tx.dropIndex(staff, "lookup");
                assert(
                    !(yield* tx.indexes(staff)).some((index) => index.name === "lookup"),
                    "A drop is visible later in its transaction"
                );
                assert(
                    yield* tx.insert(staff, duplicate.key, duplicate.value),
                    "A dropped unique index no longer constrains its transaction"
                );
                return yield* Effect.fail("abort index drop");
            })
        )
    );
    assert(Exit.isFailure(rolledBack), "The index drop transaction was rolled back");
    assert(
        (yield* tables.indexes(staff)).some((index) => index.name === "lookup"),
        "A rolled-back drop keeps the definition"
    );
    assert(
        !(yield* tables.insert(staff, duplicate.key, duplicate.value)),
        "A rolled-back drop keeps uniqueness"
    );

    yield* tables.dropIndex(staff, "lookup");
    yield* tables.dropIndex(staff, "skills");
    assert((yield* tables.indexes(staff)).length === 0, "Dropped indexes are no longer listed");
    assert(
        yield* tables.insert(staff, duplicate.key, duplicate.value),
        "A dropped unique index no longer constrains later transactions"
    );
    rows = [...rows, duplicate];
    yield* expect({ where: where.eq(field("badge"), "Alpha") }, "Equality on a dropped index field");
    yield* expect(
        { where: where.contains(field("skills"), "typing") },
        "Membership on a dropped array index"
    );
    yield* expect({ orderBy: [{ field: field("badge") }], limit: 3 }, "Order on a dropped index field");

    yield* tables.dropIndex(staff, "lookup");
    yield* tables.dropIndex(staff, "never-ensured");
    yield* tables.dropIndex(Table.make<Employee>({ name: "index-removal-empty" }), "lookup");
    assert(
        Exit.isFailure(yield* Effect.exit(tables.dropIndex(staff, "__party_tables_schema__"))),
        "The schema stamp cannot be dropped"
    );
    assert(
        Exit.isFailure(yield* Effect.exit(tables.withReadTransaction(tables.dropIndex(staff, "lookup")))),
        "Dropping an index requires a write transaction"
    );

    // The same name on another, non-unique field, then dropped and redefined again
    // within one transaction: no stale entries, projections or constraints remain.
    yield* tables.transaction((tx) =>
        Effect.gen(function* () {
            yield* tx.ensureIndex(staff, { name: "lookup", field: field("badge") });
            yield* tx.dropIndex(staff, "lookup");
            yield* tx.ensureIndex(staff, { name: "lookup", field: field("desk") });
            assert(
                names(yield* tx.query(staff, { where: where.eq(field("desk"), "Alpha") })) === "c,d",
                "A same-name index on another field answers queries in its transaction"
            );
        })
    );
    // The earlier unique "lookup" left no constraint behind: "desk" repeats "Alpha".
    assert(
        names(yield* tables.query(staff, { where: where.eq(field("desk"), "Alpha") })) === "c,d",
        "Duplicate values are accepted by the non-unique replacement"
    );
    for (const value of ["x", "y", "Alpha", "alpha"])
        yield* expect({ where: where.eq(field("desk"), value) }, `Replacement equality for ${value}`);
    yield* expect({ where: where.ilike(field("desk"), "alpha") }, "Replacement case-insensitive match");
    yield* expect({ where: where.ilike(field("desk"), "X%") }, "Replacement case-insensitive prefix");
    yield* expect({ orderBy: [{ field: field("desk") }] }, "Replacement order has no stale entries");
    yield* expect(
        { orderBy: [{ field: field("desk"), direction: "desc" }], limit: 2 },
        "Replacement descending window"
    );

    // Each "room" repeats another row's "desk", so a stale "lookup" entry would
    // fail the unique backfill. A stale "skills" element would match "teams".
    yield* tables.ensureIndex(staff, { name: "skills", field: field("skills"), multiEntry: true });
    yield* tables.transaction((tx) =>
        Effect.gen(function* () {
            yield* tx.dropIndex(staff, "lookup");
            yield* tx.dropIndex(staff, "skills");
            yield* tx.ensureIndex(staff, { name: "lookup", field: field("room"), unique: true });
            yield* tx.ensureIndex(staff, { name: "skills", field: field("teams"), multiEntry: true });
        })
    );
    const redefined = yield* tables.indexes(staff);
    const relookup = redefined.find((index) => index.name === "lookup");
    const reskills = redefined.find((index) => index.name === "skills");
    assert(
        redefined.length === 2 &&
            relookup?.unique === true &&
            relookup.field.path.join() === "room" &&
            reskills?.multiEntry === true &&
            reskills.field.path.join() === "teams",
        "Index listing reflects the redefinitions"
    );
    assert(
        !(yield* tables.insert(staff, "e", { badge: "e", desk: "e", room: "y", skills: [], teams: [] })),
        "A unique redefinition enforces its own field"
    );
    yield* expect({ where: where.gte(field("room"), "x") }, "Unique redefinition range");
    yield* expect({ orderBy: [{ field: field("room"), direction: "desc" }] }, "Unique redefinition order");
    for (const value of ["welding", "typing", "red"])
        yield* expect(
            { where: where.contains(field("teams"), value) },
            `Array redefinition membership for ${value}`
        );
});

/** The same names can belong to different builds, or become owned by the
 * application. A cache observation must not outlive the build it described. */
const runAutomaticIndexContract = Effect.fnUntraced(function* (tables: TablesService) {
    const table = Table.make<Employee>({ name: "automatic-index-lifecycle" });
    yield* tables.putMany(table, employees);
    const lazy = { name: "query:badge", field: field("badge") };
    const pin = { name: "query:skills", field: field("skills"), multiEntry: true };
    const constraint = { name: "query:constraint", field: field("desk"), unique: true };
    for (const index of [lazy, pin, constraint]) yield* tables.ensureIndex(table, index, { automatic: true });
    const info = () =>
        tables.indexes(table).pipe(Effect.map((indexes) => indexes.find((i) => i.name === lazy.name)?.usage));
    const first = yield* info();
    assert(
        first?.rowsAtBuild === 3 && first.keysAtBuild === 6 && first.keyBytesAtBuild > 0,
        "Automatic index records row, regular and folded key costs."
    );
    const matches = yield* tables.query(table, { where: where.eq(field("badge"), "Alpha") });
    assert(names(matches) === "a", "Automatic index is readable.");
    const used = yield* info();
    assert(
        used?.reads === 1 && used.rowsReturned === 1 && used.lastUsedAt >= first!.builtAt,
        "A logical read records the access path and candidate count."
    );
    yield* tables.maintainIndexes(table, { limit: 0, maxIdleMs: 0 });
    yield* tables.ensureIndex(table, pin);
    const dropped = yield* Effect.exit(
        tables.transaction((tx) =>
            Effect.gen(function* () {
                assert(
                    (yield* tx.maintainIndexes(table, { maxIdleMs: 0 })).join() === lazy.name,
                    "Reclaim only automatic indexes."
                );
                return yield* Effect.fail("abort removal");
            })
        )
    );
    assert(
        Exit.isFailure(dropped) && (yield* info())?.id === first!.id,
        "Rollback preserves automatic index identity."
    );
    assert(
        (yield* tables.maintainIndexes(table, { maxIdleMs: 0, keep: new Set([lazy.name]) })).length === 0,
        "Active demand pins automatic indexes."
    );
    assert(
        (yield* tables.maintainIndexes(table, { maxIdleMs: 0 })).join() === lazy.name,
        "Idle automatic index is dropped."
    );
    assert(
        (yield* tables.indexes(table)).every((i) => i.usage === undefined),
        "Explicit and unique indexes are pinned."
    );
    yield* tables.ensureIndex(table, lazy, { automatic: true });
    const rebuilt = yield* info();
    assert(
        rebuilt?.id !== first?.id && rebuilt?.reads === 0,
        "Recreating a name does not inherit observations."
    );
    yield* tables.put(table, "a", { ...employees[0]!.value, badge: "changed", skills: ["typing"] });
    assert(
        names(yield* tables.query(table, { where: where.contains(field("skills"), "typing") })) === "a,b",
        "Promoting an index keeps its storage metadata."
    );
    assert(
        names(yield* tables.query(table, { where: where.eq(field("badge"), "changed") })) === "a",
        "Rebuilding preserves all row values."
    );
});
