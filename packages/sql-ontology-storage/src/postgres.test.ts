import * as PgClient from "@effect/sql-pg/PgClient";
import { queryData, readObjects } from "@party-stack/ontology-backend";
import { executeQuery } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { deployFixture, ownedFixture, upgradeFixture } from "@party-stack/ontology-backend/testing";
import {
    adapter,
    inputPath,
    schema as s,
    implementation as makeImplementation,
    Type,
    StringConstraint,
    type TypeDef,
    type OntologyIR,
    type OntologyReference,
} from "@party-stack/ontology-spec";
import { createOntology } from "@party-stack/ontology-spec/program";
import { cast } from "@party-stack/ontology-spec/query";
import * as q from "@party-stack/ontology-spec/query/ir";
import {
    encodeValue,
    keyCode,
    transactionError,
    type ColumnLayout,
} from "@party-stack/ontology-storage/driver";
import {
    installModule,
    buildModule,
    generateMigration,
    previewMigration,
    moduleInventory,
    moduleFingerprint,
    compileUpgradePlan,
    revisionGuard,
    columnLayouts,
    planStorageChange,
    readModuleState,
} from "@party-stack/ontology-storage/module";
import {
    Table,
    applyQuery,
    eq,
    field,
    ilike,
    not,
    or,
    type Query,
} from "@party-stack/ontology-storage/tables";
import { notesUpgradeFixture } from "@party-stack/ontology-storage/testing";
import { Deferred, Effect, Exit, Fiber, Redacted } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import { ConnectionError, SqlError } from "effect/sql/SqlError";
import { expect, inject, test } from "vitest";
import { compileColumns } from "./columns.js";
import { makePostgresCapture, makePostgresReplicationManager } from "./postgres-capture.js";
import { makePostgresMigrations } from "./postgres-migrations.js";
import { make } from "./tables.js";
import type { OwnedTransaction } from "@party-stack/ontology-backend/owned";
import type { StoreCapture } from "@party-stack/ontology-storage";
import type { Scope } from "effect";

const url = inject("postgresUrl");
const layer = () => PgClient.layer({ url: Redacted.make(url), maxConnections: 12 });
const prefix = () => `pg_test_${crypto.randomUUID().replaceAll("-", "")}`;
const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient | Scope.Scope>) =>
    Effect.runPromise(effect.pipe(Effect.scoped, Effect.provide(layer())));

test("native PostgreSQL keeps non-string rows in negated ILIKE and disjunctions", async () => {
    await run(
        Effect.gen(function* () {
            const tables = yield* make({ prefix: prefix() });
            for (const backfill of [false, true]) {
                const rows = Table.make<{ name: unknown }>({
                    name: `mixed-folded-${backfill ? "backfill" : "writes"}`,
                });
                const data = [undefined, null, false, true, 0, "Alpha", "beta"].map((name, n) => ({
                    key: String(n),
                    value: { name },
                }));
                const index = { name: "name", field: field("name") };
                if (!backfill) yield* tables.ensureIndex(rows, index);
                yield* tables.putMany(rows, data);
                if (backfill) yield* tables.ensureIndex(rows, index);
                const positive = ilike(field("name"), "al%");
                const queries: Query[] = [
                    { where: not(positive) },
                    { where: or(positive, eq(field("name"), true)) },
                    { where: or(not(positive), eq(field("name"), "Alpha")), offset: 1, limit: 4 },
                ];
                for (const query of queries)
                    expect(yield* tables.query(rows, query)).toEqual(applyQuery(data, query));
            }
        })
    );
});

test("native PostgreSQL ranks and windows each partition independently", async () => {
    await run(
        Effect.gen(function* () {
            const tables = yield* make({ prefix: prefix() });
            const rows = Table.make<{ group: string; n: number }>({ name: "partitioned" });
            yield* tables.transaction((tx) =>
                Effect.gen(function* () {
                    for (let n = 0; n < 20; n++)
                        yield* tx.put(rows, String(n), { group: n % 2 ? "b" : "a", n });
                    for (const name of ["group", "n"])
                        yield* tx.ensureIndex(rows, { name, field: field(name) });
                })
            );
            const selected = yield* tables.read((tx) =>
                tx.queryGrouped!(rows, field("group"), {
                    orderBy: [{ field: field("n"), direction: "desc" }],
                    offset: 1,
                    limit: 2,
                })
            );
            expect(selected?.map((row) => row.value.n).sort((a, b) => a - b)).toEqual([14, 15, 16, 17]);
        })
    );
});

test("independent writers overlap and a read transaction keeps its snapshot without blocking writes", async () => {
    await run(
        Effect.gen(function* () {
            const tables = yield* make({ prefix: prefix() });
            const rows = Table.make<number>({ name: "values" });
            yield* tables.put(rows, "a", 0);
            yield* tables.put(rows, "b", 0);
            const ready = yield* Deferred.make<void>();
            const release = yield* Deferred.make<void>();
            const entered = new Set<string>();
            const write = (id: string) =>
                tables.transaction((tx) =>
                    Effect.gen(function* () {
                        const value = yield* tx.get(rows, id);
                        entered.add(id);
                        if (entered.size === 2) yield* Deferred.succeed(ready, undefined);
                        yield* Deferred.await(release);
                        yield* tx.put(rows, id, value! + 1);
                    })
                );
            const writers = yield* Effect.forkChild(
                Effect.all([write("a"), write("b")], { concurrency: "unbounded" })
            );
            yield* Deferred.await(ready).pipe(
                Effect.timeout("3 seconds"),
                Effect.ensuring(Deferred.succeed(release, undefined))
            );
            yield* Fiber.join(writers);
            expect(yield* tables.get(rows, "a")).toBe(1);
            expect(yield* tables.get(rows, "b")).toBe(1);

            const snapshotReady = yield* Deferred.make<void>();
            const updated = yield* Deferred.make<void>();
            const snapshot = yield* Effect.forkChild(
                tables.read((tx) =>
                    Effect.gen(function* () {
                        expect(yield* tx.get(rows, "a")).toBe(1);
                        yield* Deferred.succeed(snapshotReady, undefined);
                        yield* Deferred.await(updated);
                        expect(yield* tx.get(rows, "a")).toBe(1);
                    })
                )
            );
            yield* Deferred.await(snapshotReady);
            yield* tables
                .put(rows, "a", 2)
                .pipe(Effect.timeout("3 seconds"), Effect.ensuring(Deferred.succeed(updated, undefined)));
            yield* Fiber.join(snapshot);
            expect(yield* tables.get(rows, "a")).toBe(2);
        })
    );
});

test("schema change tokens follow snapshot isolation across independent connections", async () => {
    await run(
        Effect.gen(function* () {
            const name = prefix();
            const a = yield* make({ prefix: name });
            const b = yield* make({ prefix: name });
            const table = Table.make<string>({ name: "model" });
            yield* a.put(table, "definition", "before");
            const token = yield* a.transaction((tx) => tx.changeToken!(table));
            expect(token).toBeDefined();
            expect(yield* b.changeToken!(table)).toBe(token);
            const ready = yield* Deferred.make<void>();
            const commit = yield* Deferred.make<void>();
            const reader = yield* Effect.forkChild(
                a.read((tx) =>
                    Effect.gen(function* () {
                        expect(yield* tx.changeToken!(table)).toBe(token);
                        yield* Deferred.succeed(ready, undefined);
                        yield* Deferred.await(commit);
                        expect(yield* tx.get(table, "definition")).toBe("before");
                        expect(yield* tx.changeToken!(table)).toBe(token);
                    })
                )
            );
            yield* Deferred.await(ready).pipe(Effect.timeout("3 seconds"));
            yield* b
                .put(table, "definition", "after")
                .pipe(Effect.timeout("3 seconds"), Effect.ensuring(Deferred.succeed(commit, undefined)));
            yield* Fiber.join(reader);
            expect(yield* a.changeToken!(table)).not.toBe(token);
            expect(yield* a.get(table, "definition")).toBe("after");
        })
    );
});

test("write-intent reads preserve increments and predicate coordination prevents write skew", async () => {
    await run(
        Effect.gen(function* () {
            const tables = yield* make({ prefix: prefix() });
            const rows = Table.make<number>({ name: "counter" });
            yield* tables.put(rows, "value", 0);
            let attempts = 0;
            yield* Effect.all(
                Array.from({ length: 8 }, () =>
                    tables.transaction((tx) =>
                        Effect.gen(function* () {
                            attempts++;
                            const value = yield* tx.get(rows, "value", { forUpdate: true });
                            yield* Effect.sleep("3 millis");
                            yield* tx.put(rows, "value", value! + 1);
                        })
                    )
                ),
                { concurrency: "unbounded" }
            );
            expect(yield* tables.get(rows, "value")).toBe(8);
            expect(attempts).toBe(8);
            const shifts = Table.make<{ active: boolean }>({ name: "shifts" });
            yield* tables.put(shifts, "a", { active: true });
            yield* tables.put(shifts, "b", { active: true });
            yield* Effect.all(
                ["a", "b"].map((id) =>
                    tables.transaction((tx) =>
                        Effect.gen(function* () {
                            const active = yield* tx.query(shifts, {
                                where: eq(field("active"), true),
                            });
                            yield* Effect.sleep("5 millis");
                            if (active.length > 1) yield* tx.put(shifts, id, { active: false });
                        })
                    )
                ),
                { concurrency: "unbounded" }
            );
            expect((yield* tables.query(shifts)).filter((row) => row.value.active)).toHaveLength(1);
        })
    );
}, 30000);

test("a bulk lookup in a writer retains missing keys and existing keys until commit", async () => {
    await run(
        Effect.gen(function* () {
            const tables = yield* make({ prefix: prefix() });
            const rows = Table.make<number>({ name: "coordination" });
            yield* tables.put(rows, "present", 1);
            for (const size of [3, 450]) {
                const absent = "missing-" + size;
                const keys = ["present", absent, ...Array.from({ length: size }, (_, i) => String(i))];
                const entered = yield* Deferred.make<void>();
                const proceed = yield* Deferred.make<void>();
                const reader = yield* tables
                    .transaction((tx) =>
                        Effect.gen(function* () {
                            const before = yield* tx.getMany(rows, keys);
                            yield* Deferred.succeed(entered, undefined);
                            yield* Deferred.await(proceed);
                            expect(yield* tx.getMany(rows, keys)).toEqual(before);
                        })
                    )
                    .pipe(Effect.forkChild);
                yield* Deferred.await(entered);
                const write = yield* tables.put(rows, absent, 2).pipe(Effect.forkChild);
                yield* Effect.sleep("20 millis");
                const delayed = write.pollUnsafe() === undefined;
                yield* Deferred.succeed(proceed, undefined);
                yield* Fiber.join(reader);
                yield* Fiber.join(write);
                expect(delayed).toBe(true);
                expect(yield* tables.get(rows, absent)).toBe(2);
            }
        })
    );
}, 30_000);

test("only confirmed transaction aborts retry; caught SQL failures still roll back", async () => {
    await run(
        Effect.gen(function* () {
            const tables = yield* make({ prefix: prefix() });
            const sql = yield* SqlClient.SqlClient;
            const rows = Table.make<number>({ name: "errors" });
            let attempts = 0;
            const failed = yield* Effect.exit(
                tables.transaction((tx) =>
                    Effect.gen(function* () {
                        attempts++;
                        yield* tx.put(rows, "before", 1);
                        // The native statement failure is caught by the caller; COMMIT must still fail.
                        yield* Effect.exit(
                            tx.put(rows, Array.from({ length: 1000 }, () => crypto.randomUUID()).join(""), 2)
                        );
                    })
                )
            );
            expect(Exit.isFailure(failed)).toBe(true);
            expect(attempts).toBe(1);
            expect(yield* tables.get(rows, "before")).toBeUndefined();
            let aborts = 0;
            yield* tables.transaction((tx) =>
                Effect.gen(function* () {
                    if (aborts++ === 0)
                        yield* sql.unsafe(
                            "DO $$ BEGIN RAISE EXCEPTION 'test rollback' USING ERRCODE = '40001'; END $$"
                        );
                    yield* tx.put(rows, "after", 3);
                })
            );
            expect(aborts).toBe(2);
            expect(yield* tables.get(rows, "after")).toBe(3);
        })
    );
});

const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    functions: [],
    objectTypes: [
        {
            name: "Counter",
            displayName: "Counter",
            pluralDisplayName: "Counters",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "ID", type: Type.string({}) },
                { name: "count", displayName: "Count", type: Type.integer({}) },
            ],
        },
        // A different type uses attachments. Counter writes must still avoid the
        // predicate lock on the shared blob roots table while another write is open.
        {
            name: "Document",
            displayName: "Document",
            pluralDisplayName: "Documents",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "ID", type: Type.string({}) },
                { name: "file", displayName: "File", type: Type.attachment({}) },
            ],
        },
    ],
    actionTypes: [
        {
            name: "increment",
            displayName: "Increment",

            parameters: [{ name: "id", displayName: "ID", type: Type.string({}) }],
        },
    ],
};

test("a native document, a split root and ordinary object reads share the PostgreSQL snapshot during writes", async () => {
    await run(
        Effect.gen(function* () {
            const id = prefix();
            const sql = yield* SqlClient.SqlClient;
            const tables = yield* make({ prefix: id });
            const namespace = "doc";
            const module = {
                revision: "1",
                ontology: { ...ir, objectTypes: [ir.objectTypes[0]!] },
                indexes: [
                    {
                        name: "counts",
                        kind: "ordered" as const,
                        objectType: "Counter",
                        expressions: [inputPath("count")],
                    },
                ],
            };
            const install = yield* installModule({ tables, namespace, module });
            const layout = compileColumns(id, columnLayouts(install)[0]!, "pg");
            const column = layout.nativeKey(field("count"))!.column;
            const root = (name: string) =>
                q.sub(name, {
                    from: { binding: "c", source: { objectType: "Counter" } },
                    select: [q.selectField("value", q.field("c", "count"))],
                });
            const native = root("native");
            const mixed = { select: [native, root("portable")] };
            const started = yield* Deferred.make<void>();
            const written = yield* Deferred.make<void>();
            let calls = 0;
            const owner = yield* ownedFixture({
                namespace,
                tables,
                module,
                store: {
                    execute(document, { tx }) {
                        if (document.select.length !== 1 || document.select[0] !== native) return;
                        // A deliberately narrow native implementation. Use the real
                        // SQL client as well as the object reader on either side of
                        // a concurrent commit. Only their common snapshot is valid.
                        const select = sql<{
                            value: number;
                        }>`SELECT ${sql(column)} AS value FROM ${sql(layout.name)} ORDER BY row_key`.pipe(
                            Effect.orDie
                        );
                        return Effect.gen(function* () {
                            calls++;
                            const before = yield* select;
                            yield* Deferred.succeed(started, undefined);
                            yield* Deferred.await(written);
                            expect(yield* select).toEqual(before);
                            expect((yield* tx.get("Counter", "a"))?.count).toBe(before[0]?.value);
                            return { native: before };
                        });
                    },
                },
            });
            const put = (count: number) =>
                owner.storage.transaction((tx) => tx.put("Counter", { id: "a", count }));
            yield* put(1);
            const query = queryData(owner, mixed);
            const read = yield* Effect.forkChild(query);
            yield* Deferred.await(started).pipe(
                Effect.andThen(put(2)),
                Effect.timeout("5 seconds"),
                Effect.ensuring(Deferred.succeed(written, undefined))
            );
            const old = [{ value: 1 }],
                current = [{ value: 2 }];
            expect(yield* Fiber.join(read)).toEqual({ native: old, portable: old });
            expect(yield* query).toEqual({ native: current, portable: current });
            expect(yield* queryData(owner, { select: [native] })).toEqual({ native: current });
            expect(calls).toBe(3);
        })
    );
}, 15000);

const logical = Effect.fnUntraced(function* (id: string, relation?: string) {
    const sql = yield* SqlClient.SqlClient;
    const publication = `${id}_pub`;
    const slot = `${id}_slot`;
    yield* Effect.acquireRelease(
        relation
            ? sql`CREATE PUBLICATION ${sql(publication)} FOR TABLE ${sql(relation)}`
            : sql`CREATE PUBLICATION ${sql(publication)} FOR TABLE ${sql(`${id}_rows`)} (table_name, row_key, data)`,
        () => sql`DROP PUBLICATION ${sql(publication)}`.pipe(Effect.orDie)
    );
    yield* Effect.acquireRelease(
        sql`SELECT lsn::text FROM pg_create_logical_replication_slot(${slot}, 'pgoutput')`,
        () => sql`SELECT pg_drop_replication_slot(${slot})`.pipe(Effect.orDie)
    );
    return { slot, publication, capture: yield* makePostgresCapture({ prefix: id, publication, slot }) };
});
test.each(["journal", "pgoutput"])(
    "%s follows publication order, supports snapshot catch-up, and deduplicates concurrent actions",
    async (driver) => {
        await run(
            Effect.gen(function* () {
                const id = prefix();
                const tables = yield* make({ prefix: id });
                const capture = driver === "pgoutput" ? (yield* logical(id)).capture : undefined;
                const started = yield* Deferred.make<void>();
                const release = yield* Deferred.make<void>();
                let parallelAttempts = 0;
                const backend = yield* ownedFixture({
                    namespace: "owned",
                    tables,
                    ir,
                    store: { capture },
                    history: { maxCommits: Infinity },
                    mutators: {
                        increment: (tx: OwnedTransaction, request) =>
                            Effect.gen(function* () {
                                const id = request.parameters.id as string;
                                if (id.startsWith("parallel-")) {
                                    parallelAttempts++;
                                    yield* Effect.sleep("10 millis");
                                }
                                const previous = yield* tx.get("Counter", id);
                                yield* tx.put("Counter", { id, count: Number(previous?.count ?? 0) + 1 });
                                if (id === "slow") {
                                    yield* Deferred.succeed(started, undefined);
                                    yield* Deferred.await(release);
                                }
                            }),
                    },
                });
                const slow = yield* Effect.forkChild(
                    backend.applyAction({ id: "slow-op", name: "increment", parameters: { id: "slow" } })
                );
                yield* Deferred.await(started);
                const fast = yield* backend
                    .applyAction({ id: "fast-op", name: "increment", parameters: { id: "fast" } })
                    .pipe(
                        Effect.timeout("3 seconds"),
                        Effect.onError(() => Deferred.succeed(release, undefined))
                    );
                const snapshot = yield* readObjects(backend, objectSubset("Counter"));
                expect(snapshot.rows.map((row) => row.key)).toEqual(["fast"]);
                yield* Deferred.succeed(release, undefined);
                const late = yield* Fiber.join(slow);
                expect(JSON.parse(late.cursor!).revision).toBeGreaterThan(JSON.parse(fast.cursor!).revision);
                const catchup = yield* backend.changes!.pull({ cursor: snapshot.cursor });
                expect(catchup.commits.map((commit) => commit.operationId)).toEqual(["slow-op"]);
                const action = { id: "duplicate", name: "increment", parameters: { id: "same" } };
                const [first, second] = yield* Effect.all(
                    [backend.applyAction(action), backend.applyAction(action)],
                    { concurrency: "unbounded" }
                );
                expect(first).toEqual(second);
                expect(
                    (yield* readObjects(backend, objectSubset("Counter"))).rows.find(
                        (row) => row.key === "same"
                    )?.value.count
                ).toBe(1);
                yield* backend.storage.transaction((tx) =>
                    Effect.forEach(
                        Array.from({ length: 16 }, (_, i) => `parallel-${i}`),
                        (id) => tx.put("Counter", { id, count: 0 }),
                        { discard: true }
                    )
                );
                yield* Effect.all(
                    Array.from({ length: 16 }, (_, i) =>
                        backend.applyAction({
                            id: `parallel-op-${i}`,
                            name: "increment",
                            parameters: { id: `parallel-${i}` },
                        })
                    ),
                    { concurrency: 8 }
                );
                expect(parallelAttempts).toBe(16);
                const log = yield* backend.changes!.pull({ cursor: snapshot.cursor });
                expect(log.commits).toHaveLength(19);
                expect(log.commits[2]!.changes).toHaveLength(16);
                const physicalJournal = Table.make({ name: JSON.stringify(["backend", "owned", "journal"]) });
                expect((yield* tables.query(physicalJournal)).length).toBe(capture ? 0 : 20);
                const rows = (yield* readObjects(backend, objectSubset("Counter"))).rows;
                expect(
                    rows.filter((row) => String(row.key).startsWith("parallel-") && row.value.count === 1)
                ).toHaveLength(16);
            })
        );
    },
    15000
);

test("publication coordination lasts until commit and rollback gaps cannot hide a later commit", async () => {
    await run(
        Effect.gen(function* () {
            const tables = yield* make({ prefix: prefix() });
            const rows = Table.make<number>({ name: "published" });
            yield* tables.put(rows, "seed", 0);
            const allocated = yield* Deferred.make<void>();
            const release = yield* Deferred.make<void>();
            const first = yield* Effect.forkChild(
                tables.transaction((tx) =>
                    Effect.gen(function* () {
                        yield* tx.put(rows, "first", 1);
                        const revision = yield* tx.allocateRevision("stream");
                        yield* Deferred.succeed(allocated, undefined);
                        yield* Deferred.await(release);
                        return revision;
                    })
                )
            );
            yield* Deferred.await(allocated);
            const second = yield* Effect.forkChild(
                tables.transaction((tx) =>
                    Effect.gen(function* () {
                        yield* tx.put(rows, "second", 2);
                        return yield* tx.allocateRevision("stream");
                    })
                )
            );
            yield* Effect.sleep("30 millis");
            expect((yield* tables.query(rows)).map((row) => row.key)).toEqual(["seed"]);
            yield* Deferred.succeed(release, undefined);
            const revisions = yield* Effect.all([Fiber.join(first), Fiber.join(second)]);
            expect(revisions[1]).toBeGreaterThan(revisions[0]!);
            const aborted = yield* Effect.exit(
                tables.transaction((tx) =>
                    Effect.andThen(tx.allocateRevision("stream"), Effect.fail("abort after allocation"))
                )
            );
            expect(Exit.isFailure(aborted)).toBe(true);
            expect(yield* tables.allocateRevision("stream")).toBeGreaterThan(revisions[1]! + 1);
        })
    );
});

test("a lost COMMIT reply never replays a transaction that already committed", async () => {
    await run(
        Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const withTransaction: SqlClient.SqlClient["withTransaction"] = (body) =>
                sql.withTransaction(body).pipe(
                    Effect.andThen(
                        Effect.fail(
                            new SqlError({
                                reason: new ConnectionError({ cause: new Error("lost COMMIT reply") }),
                            })
                        )
                    )
                );
            const client: SqlClient.SqlClient = new Proxy(sql, {
                get: (target, property) =>
                    property === "withTransaction"
                        ? withTransaction
                        : property === "withoutTransforms"
                          ? () => client
                          : Reflect.get(target, property),
            });
            const physicalPrefix = prefix();
            const tables = yield* make({ prefix: physicalPrefix }).pipe(
                Effect.provideService(SqlClient.SqlClient, client)
            );
            const rows = Table.make<number>({ name: "uncertain" });
            let attempts = 0;
            const result = yield* Effect.exit(
                tables.transaction((tx) => {
                    attempts++;
                    return tx.put(rows, "committed", 1);
                })
            );
            expect(Exit.isFailure(result)).toBe(true);
            expect(attempts).toBe(1);
            expect(
                yield* sql`SELECT data FROM ${sql(`${physicalPrefix}_rows`)} WHERE table_name=${rows.name}`
            ).toHaveLength(1);
        })
    );
});

test("actual cross-key deadlocks restart the complete database transaction", async () => {
    await run(
        Effect.gen(function* () {
            const tables = yield* make({ prefix: prefix() });
            const rows = Table.make<number>({ name: "deadlock" });
            yield* tables.put(rows, "a", 0);
            yield* tables.put(rows, "b", 0);
            const ready = yield* Deferred.make<void>();
            const entered = new Set<string>();
            let attempts = 0;
            const update = (first: string, second: string) =>
                tables.transaction((tx) =>
                    Effect.gen(function* () {
                        attempts++;
                        yield* tx.get(rows, first, { forUpdate: true });
                        entered.add(first);
                        if (entered.size === 2) yield* Deferred.succeed(ready, undefined);
                        yield* Deferred.await(ready);
                        const other = yield* tx.get(rows, second, { forUpdate: true });
                        yield* tx.put(rows, second, other! + 1);
                    })
                );
            yield* Effect.all([update("a", "b"), update("b", "a")], { concurrency: "unbounded" });
            expect(attempts).toBeGreaterThan(2);
            expect(yield* tables.get(rows, "a")).toBe(1);
            expect(yield* tables.get(rows, "b")).toBe(1);
        })
    );
}, 15000);

test("journal compaction preserves the head after all entries expire", async () => {
    await run(
        Effect.gen(function* () {
            const tables = yield* make({ prefix: prefix() });
            const backend = yield* ownedFixture({
                namespace: "expiring",
                ir,
                tables,
                history: { maxAgeMs: 0, maxCommits: 2 },
                mutators: {
                    increment: (tx, request) => tx.put("Counter", { id: request.parameters.id, count: 1 }),
                },
            });
            let revision = 0;
            for (let i = 0; i < 4; i++) {
                const receipt = yield* backend.applyAction({
                    id: `op-${i}`,
                    name: "increment",
                    parameters: { id: `row-${i}` },
                });
                const next = JSON.parse(receipt.cursor!).revision as number;
                expect(next).toBeGreaterThan(revision);
                revision = next;
                const snapshot = yield* readObjects(backend, objectSubset("Counter"));
                expect(JSON.parse(snapshot.cursor!).revision).toBe(revision);
                expect((yield* backend.changes!.pull({ cursor: snapshot.cursor })).commits).toEqual([]);
            }
        })
    );
});

test("pgoutput and the journal agree on replay, including a rollback after tagging and a lost response", async () => {
    await run(
        Effect.gen(function* () {
            const record = Effect.fnUntraced(function* (wal: false | "direct" | "shared") {
                const id = prefix();
                const tables = yield* make({ prefix: id });
                const shared = wal === "shared" ? yield* sharedSlot(id, undefined, 3) : undefined;
                const log = shared
                    ? { ...shared.config, capture: shared.capture }
                    : wal
                      ? yield* logical(id)
                      : undefined;
                let abort = false;
                const capture: StoreCapture = Effect.fnUntraced(function* (binding) {
                    if (!log) return;
                    const native = yield* log.capture(binding);
                    if (!native) throw new Error("Expected a real logical slot.");
                    return {
                        ...native,
                        tag: Effect.fnUntraced(function* (tag) {
                            yield* native.tag(tag);
                            if (abort)
                                return yield* transactionError("Backend", "Injected abort after emission.");
                        }),
                    };
                });
                const namespace = "reconnect";
                const config = {
                    ir,
                    namespace,
                    tables,
                    store: { capture },
                    mutators: {
                        increment: (tx: OwnedTransaction) =>
                            Effect.gen(function* () {
                                const row = yield* tx.get("Counter", "a");
                                yield* tx.put("Counter", { id: "a", count: Number(row?.count ?? 0) + 1 });
                            }),
                    },
                };
                const owner = yield* ownedFixture(config);
                const action = { name: "increment", id: "first", parameters: { id: "a" } };
                const before = yield* owner.applyAction(action);
                const snapshot = yield* readObjects(owner, objectSubset("Counter"));
                expect(snapshot.cursor).toBe(before.cursor);
                if (wal) {
                    abort = true;
                    yield* Effect.flip(owner.applyAction({ ...action, id: "aborted" }));
                    abort = false;
                    expect(yield* readObjects(owner, objectSubset("Counter"))).toEqual(snapshot);
                    expect((yield* owner.changes!.pull({ cursor: before.cursor })).commits).toEqual([]);
                    expect((yield* Effect.flip(ownedFixture({ ...config, store: {} }))).kind).toBe(
                        "InvalidConfiguration"
                    );
                }
                const retry = { ...action, id: "second" };
                const receipt = yield* owner.applyAction(retry);
                yield* owner.storage.transaction((tx) =>
                    Effect.gen(function* () {
                        yield* tx.put("Counter", { id: "a", count: 10 });
                        yield* tx.put("Counter", { id: "a", count: 11 });
                        yield* tx.append("Counter", [
                            { id: "β", count: 11 },
                            { id: "z", count: 99 },
                        ]);
                        yield* tx.delete("Counter", "z");
                    })
                );
                yield* owner.storage.transaction((tx) => tx.delete("Counter", "a"));
                if (shared) {
                    expect((yield* shared.manager.step).commits).toBe(4);
                    // Four successful commits and one sequence gap. Retain exactly
                    // three actual commits, excluding the rolled-back operation.
                    expect((yield* Effect.flip(owner.changes!.pull({}))).kind).toBe("HistoryExpired");
                }
                const pageRequest = { cursor: snapshot.cursor, limit: 1 };
                const first = yield* owner.changes!.pull(pageRequest);
                expect(first.hasMore).toBe(true);
                expect(first.cursor).toBe(receipt.cursor);
                // Lose the response and reconnect with a fresh client pool. Peeking
                // cannot implicitly consume a page or acknowledge a caller's cursor.
                const resumed = yield* Effect.gen(function* () {
                    const fresh = yield* make({ prefix: id });
                    const capture = log
                        ? yield* makePostgresCapture({
                              prefix: id,
                              slot: log.slot,
                              publication: log.publication,
                              mode: shared ? "shared" : "direct",
                          })
                        : undefined;
                    const next = yield* ownedFixture({ ...config, tables: fresh, store: { capture } });
                    expect(yield* next.applyAction(retry)).toEqual(receipt);
                    expect(yield* next.changes!.pull(pageRequest)).toEqual(first);
                    return yield* next.changes!.pull({ cursor: first.cursor });
                }).pipe(Effect.scoped, Effect.provide(layer()));
                expect(resumed.commits).toHaveLength(2);
                expect(resumed.hasMore).toBe(false);
                const latest = yield* readObjects(owner, objectSubset("Counter"));
                expect(resumed.cursor).toBe(latest.cursor);
                expect(latest.rows).toEqual([{ key: "β", value: { id: "β", count: 11 } }]);
                return [...first.commits, ...resumed.commits].map(({ operationId, changes }) => ({
                    operationId,
                    changes,
                }));
            });
            // Each trace owns its publication, logical slot and serving scope.
            // Close them before opening the next driver against the same database.
            const journal = yield* Effect.scoped(record(false));
            const native = yield* Effect.scoped(record("direct"));
            expect(native).toEqual(journal);
            expect(yield* Effect.scoped(record("shared"))).toEqual(journal);
            expect(native[0]).toMatchObject({
                operationId: "second",
                changes: [{ kind: "put", value: { count: 2 } }],
            });
        })
    );
}, 30000);

test("pgoutput declines when not provisioned, keeps the journal on reopen and releases resources on failure", async () => {
    await run(
        Effect.gen(function* () {
            const id = prefix();
            const tables = yield* make({ prefix: id });
            const sql = yield* SqlClient.SqlClient;
            const missing = yield* makePostgresCapture({
                prefix: id,
                publication: `${id}_pub`,
                slot: `${id}_slot`,
            });
            const config = { namespace: "declined", tables, ir, store: { capture: missing } };
            const first = yield* ownedFixture(config);
            yield* first.storage.transaction((tx) => tx.put("Counter", { id: "x", count: 1 }));
            const lost = yield* Effect.gen(function* () {
                const log = yield* logical(id);
                const owner = yield* ownedFixture({ ...config, store: { capture: log.capture } });
                yield* owner.storage.transaction((tx) => tx.delete("Counter", "x"));
                expect((yield* owner.changes!.pull({})).commits).toHaveLength(2);
                const journal = Table.make({
                    name: JSON.stringify(["backend", config.namespace, "journal"]),
                });
                expect(yield* tables.query(journal)).toHaveLength(2);
                return yield* Effect.fail("simulated failure");
            }).pipe(Effect.scoped, Effect.flip);
            expect(lost).toBe("simulated failure");
            expect(
                yield* sql`SELECT slot_name FROM pg_replication_slots WHERE slot_name=${`${id}_slot`}`
            ).toHaveLength(0);
        })
    );
});

test("pgoutput never crosses a missing WAL segment, even if a later revision is available", async () => {
    await run(
        Effect.gen(function* () {
            const id = prefix();
            const tables = yield* make({ prefix: id });
            const sql = yield* SqlClient.SqlClient;
            const { capture, slot } = yield* logical(id);
            const owner = yield* ownedFixture({ namespace: "gap", tables, ir, store: { capture } });
            const snapshot = yield* readObjects(owner, objectSubset("Counter"));
            yield* owner.storage.transaction((tx) => tx.put("Counter", { id: "x", count: 1 }));
            const recovered = yield* readObjects(owner, objectSubset("Counter"));
            yield* sql`SELECT end_lsn::text FROM pg_replication_slot_advance(${slot},pg_current_wal_lsn())`;
            yield* owner.storage.transaction((tx) => tx.put("Counter", { id: "x", count: 2 }));
            expect((yield* Effect.flip(owner.changes!.pull({ cursor: snapshot.cursor }))).kind).toBe(
                "HistoryExpired"
            );
            expect((yield* owner.changes!.pull({ cursor: recovered.cursor })).commits).toHaveLength(1);
        })
    );
});

test("a non-replication role gets journal capture even when the slot and publication exist", async () => {
    await run(
        Effect.gen(function* () {
            const id = prefix();
            const tables = yield* make({ prefix: id });
            const sql = yield* SqlClient.SqlClient;
            const { capture } = yield* logical(id);
            const unprivileged: StoreCapture = Effect.fnUntraced(function* (binding) {
                // Change only this transaction while checking the optional capability.
                yield* sql`SET LOCAL ROLE pg_monitor`.pipe(Effect.orDie);
                const provider = yield* capture(binding);
                yield* sql`RESET ROLE`.pipe(Effect.orDie);
                expect(provider).toBeUndefined();
                return provider;
            });
            const owner = yield* ownedFixture({
                namespace: "denied",
                tables,
                ir,
                store: { capture: unprivileged },
            });
            const first = yield* readObjects(owner, objectSubset("Counter"));
            yield* owner.storage.transaction((tx) => tx.put("Counter", { id: "x", count: 1 }));
            expect((yield* owner.changes!.pull({ cursor: first.cursor })).commits).toHaveLength(1);
        })
    );
});

test("pgoutput reconstructs actual scalar columns, including the old value of a key updated twice", async () => {
    await run(
        Effect.gen(function* () {
            const id = prefix();
            const tables = yield* make({ prefix: id, maxParameters: 8 });
            const namespace = "native-log";
            const module = notesUpgradeFixture.contentAndPins;
            const schema = yield* installModule({ tables, namespace, module });
            const relation = compileColumns(id, columnLayouts(schema)[0]!, "pg");
            const { capture } = yield* logical(id, relation.name);
            const owner = yield* ownedFixture({ namespace, tables, module, store: { capture } });
            const first = yield* readObjects(owner, objectSubset("Note"));
            const a = { id: "a", content: "first", pinned: false };
            const b = { ...a, content: "second", pinned: true };
            yield* owner.storage.transaction((tx) => tx.put("Note", a));
            yield* owner.storage.transaction((tx) => tx.put("Note", b));
            yield* owner.storage.transaction((tx) => tx.delete("Note", "a"));
            const page = yield* owner.changes!.pull({ cursor: first.cursor });
            expect(page.commits.map((c) => c.changes)).toEqual([
                [{ kind: "put", objectType: "Note", key: "a", value: a }],
                [{ kind: "put", objectType: "Note", key: "a", value: b }],
                [{ kind: "delete", objectType: "Note", key: "a" }],
            ]);
            expect(
                yield* tables.query(Table.make({ name: JSON.stringify(["backend", namespace, "journal"]) }))
            ).toHaveLength(0);
        })
    );
});

test("a publication limited to the old physical table blocks activation without breaking its owner", async () => {
    await run(
        Effect.gen(function* () {
            const id = prefix();
            const tables = yield* make({ prefix: id });
            const namespace = "guarded-log";
            const { v1, contentAndPins } = notesUpgradeFixture;
            const schema = yield* installModule({ tables, namespace, module: v1 });
            const relation = compileColumns(id, columnLayouts(schema)[0]!, "pg");
            const { capture } = yield* logical(id, relation.name);
            const config = { namespace, tables, store: { capture } };
            const owner = yield* ownedFixture({ ...config, module: v1 });
            const a = { id: "a", body: "first" };
            yield* owner.storage.transaction((tx) => tx.put("Note", a));
            expect((yield* Effect.flip(ownedFixture({ ...config, module: contentAndPins }))).kind).toBe(
                "InvalidConfiguration"
            );
            const activation = deployFixture(buildModule(contentAndPins), {
                ...config,
                expected: revisionGuard(schema.state),
            });
            expect((yield* Effect.flip(activation)).kind).toBe("InvalidConfiguration");
            expect(yield* readModuleState(tables, namespace)).toEqual(schema.state);
            expect((yield* readObjects(owner, objectSubset("Note"))).rows[0]?.value).toEqual(a);
            yield* owner.storage.transaction((tx) => tx.delete("Note", "a"));
            expect((yield* owner.changes!.pull({})).commits).toHaveLength(2);
        })
    );
});

test.each(["journal", "pgoutput"])(
    "%s backs an online copy across restart and an in-flight writer at cutover",
    async (driver) => {
        await run(
            Effect.gen(function* () {
                const id = prefix();
                const tables = yield* make({ prefix: id });
                const namespace = "online";
                const sql = yield* SqlClient.SqlClient;
                const { v1, contentAndPins } = notesUpgradeFixture;
                const first = yield* installModule({ tables, namespace, module: v1 });
                const physical = compileColumns(id, columnLayouts(first)[0]!, "pg");
                const provider = driver === "pgoutput" ? yield* logical(id, physical.name) : undefined;
                const options = {
                    tables,
                    namespace,
                    store: { capture: provider?.capture },
                    history: { maxCommits: 1 },
                };
                const source = yield* ownedFixture({ ...options, module: v1 });
                const next = {
                    ...options,
                    expected: { revision: "1", generation: 1 },
                    operationId: "install",
                    module: contentAndPins,
                };
                const plan = yield* planStorageChange(next);
                const target = compileColumns(id, plan.target.columns[0]!, "pg");
                const all = objectSubset("Note");
                yield* source.storage.transaction((tx) =>
                    tx.append(
                        "Note",
                        ["a", "b", "c"].map((id) => ({ id, body: id }))
                    )
                );
                const running = yield* upgradeFixture(next);
                expect((yield* running.advance({ limit: 2 })).copiedRows).toBe(2);
                yield* source.storage.transaction((tx) =>
                    Effect.gen(function* () {
                        yield* tx.delete("Note", "a");
                        yield* tx.put("Note", { id: "0", body: "missed prefix" });
                    })
                );
                // Deployment ownership is set while the copy is running.
                // Cutover has to move it with the row even on a new connection.
                const inventory = moduleInventory(namespace, namespace).table;
                const item = JSON.stringify(["Note", "0"]);
                const managed = { id: "0", body: "missed prefix" };
                yield* tables.put(inventory, item, {
                    objectType: "Note",
                    key: "0",
                    definitions: {},
                    desired: moduleFingerprint([managed, {}]),
                    installed: moduleFingerprint(managed),
                });
                yield* source.storage.transaction((tx) => tx.put("Note", { id: "b", body: "edit" }));
                yield* source.maintenance!;
                const fresh = yield* make({ prefix: id });
                const controller = yield* upgradeFixture({ ...next, tables: fresh });
                yield* controller.advance();
                expect(yield* controller.advance({ limit: 1 })).toMatchObject({
                    phase: "catchingUp",
                    replayedCommits: 1,
                });
                expect(yield* controller.advance({ limit: 1 })).toMatchObject({
                    phase: "ready",
                    replayedCommits: 2,
                });
                if (provider) {
                    // A failed target binding rolls back the whole logical activation.
                    expect((yield* Effect.flip(controller.advance({ desired: "active" }))).kind).toBe(
                        "InvalidConfiguration"
                    );
                    expect((yield* readModuleState(tables, namespace))!.revision).toBe("1");
                    expect((yield* controller.status).phase).toBe("ready");
                    yield* sql`ALTER PUBLICATION ${sql(provider.publication)} ADD TABLE ${sql(target.name)}`;
                }
                const started = yield* Deferred.make<void>();
                const release = yield* Deferred.make<void>();
                const writer = yield* Effect.forkChild(
                    source.storage.transaction((tx) =>
                        Effect.gen(function* () {
                            yield* tx.put("Note", { id: "c", body: "in flight" });
                            yield* Deferred.succeed(started, undefined);
                            yield* Deferred.await(release);
                        })
                    )
                );
                yield* Deferred.await(started);
                const cutover = yield* Effect.forkChild(controller.advance({ desired: "active" }));
                yield* Effect.sleep("30 millis");
                // A read-only connection sees the old complete state during cutover.
                expect((yield* readObjects(source, all)).rows.map((r) => r.value.body)).toEqual([
                    "missed prefix",
                    "edit",
                    "c",
                ]);
                yield* Deferred.succeed(release, undefined);
                yield* Fiber.join(writer);
                const progress = yield* Fiber.join(cutover);
                // A writer can slip in between the snapshot read and the
                // fence. A bounded tail must drain even under continuous edits.
                expect(progress.phase).toBe("active");
                const current = yield* ownedFixture({ ...options, tables: fresh, module: contentAndPins });
                const after = yield* readObjects(current, all);
                const migrated = { id: "0", content: "missed prefix", pinned: false };
                expect(yield* fresh.get(inventory, item)).toMatchObject({
                    installed: moduleFingerprint(migrated),
                    desired: moduleFingerprint([migrated, {}]),
                });
                expect(after.rows.map((r) => r.value.content)).toEqual([
                    "missed prefix",
                    "edit",
                    "in flight",
                ]);
                expect(
                    (yield* Effect.flip(source.storage.transaction((tx) => tx.delete("Note", "c")))).kind
                ).toBe("SchemaMismatch");
                yield* current.storage.transaction((tx) => tx.delete("Note", "c"));
                expect((yield* current.changes!.pull({ cursor: after.cursor })).commits[0]!.changes).toEqual([
                    { kind: "delete", objectType: "Note", key: "c" },
                ]);
            }).pipe(Effect.timeout("15 seconds"))
        );
    },
    25_000
);

test("a lost WAL segment clears staged rows before resnapshotting, including a deleted key", async () => {
    await run(
        Effect.gen(function* () {
            const id = prefix();
            const tables = yield* make({ prefix: id });
            const sql = yield* SqlClient.SqlClient;
            const namespace = "reset";
            const { v1, contentAndPins } = notesUpgradeFixture;
            const first = yield* installModule({ tables, namespace, module: v1 });
            const initial = compileColumns(id, columnLayouts(first)[0]!, "pg");
            const { capture, publication, slot } = yield* logical(id, initial.name);
            const config = { namespace, tables, store: { capture } };
            const old = yield* ownedFixture({ ...config, module: v1 });
            yield* old.storage.transaction((tx) =>
                tx.append(
                    "Note",
                    ["a", "b"].map((id) => ({ id, body: id }))
                )
            );
            const next = {
                ...config,
                operationId: "gap",
                expected: { revision: "1", generation: 1 },
                module: contentAndPins,
            };
            const change = yield* planStorageChange(next);
            const target = compileColumns(id, change.target.columns[0]!, "pg");
            const job = yield* upgradeFixture(next);
            yield* sql`ALTER PUBLICATION ${sql(publication)} ADD TABLE ${sql(target.name)}`;
            yield* job.advance();
            yield* old.storage.transaction((tx) => tx.delete("Note", "a"));
            yield* sql`SELECT end_lsn::text FROM pg_replication_slot_advance(${slot},pg_current_wal_lsn())`;
            yield* old.storage.transaction((tx) => tx.put("Note", { id: "b", body: "current" }));
            expect(yield* job.advance({ desired: "active" })).toMatchObject({
                phase: "resetting",
                restarts: 1,
            });
            expect((yield* job.advance({ limit: 1 })).phase).toBe("resetting");
            expect((yield* readModuleState(tables, namespace))!.revision).toBe("1");
            const restarted = yield* upgradeFixture(next);
            yield* restarted.advance();
            expect((yield* restarted.advance()).phase).toBe("copying");
            expect(yield* restarted.advance()).toMatchObject({ phase: "catchingUp", copiedRows: 1 });
            yield* old.storage.transaction((tx) => tx.put("Note", { id: "c", body: "last" }));
            expect((yield* restarted.advance({ desired: "active" })).phase).toBe("active");
            const current = yield* ownedFixture({ ...config, module: contentAndPins });
            expect(
                (yield* readObjects(current, objectSubset("Note"))).rows.map((r) => r.value.content)
            ).toEqual(["current", "last"]);
        })
    );
}, 25_000);

const onlineIndex = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const id = prefix();
    const tables = yield* make({ prefix: id });
    const namespace = "index-build";
    const module = notesUpgradeFixture.notes("1", "rank", Type.integer({}));
    const migrations = yield* makePostgresMigrations({ prefix: id });
    const options = { tables, namespace, store: { migrations } };
    const owner = yield* ownedFixture({ ...options, module });
    const input = Array.from({ length: 101 }, (_, n) => ({ id: String(n), rank: 101 - n }));
    yield* owner.storage.transaction((tx) => tx.append("Note", input));
    const request = {
        ...options,
        expected: { revision: "1", generation: 1 },
        operationId: "by-rank",
        module: {
            ...module,
            indexes: [
                {
                    kind: "ordered" as const,
                    name: "byRank",
                    objectType: "Note",
                    expressions: [inputPath("rank"), inputPath("id")],
                },
            ],
        },
    };
    const change = yield* planStorageChange(request);
    const relation = compileColumns(id, change.target.columns[0]!, "pg");
    const name = relation.name;
    const index = relation.indexes.get("byRank")!;
    const query = objectSubset("Note", { orderBy: [{ field: field("rank") }], limit: 3 });
    const stages = sql<{ stage: string; valid: boolean }>`
        SELECT c.relname AS stage,i.indisvalid AS valid FROM pg_catalog.pg_index i
        JOIN pg_catalog.pg_class c ON c.oid=i.indexrelid
        WHERE i.indrelid=to_regclass(${name}) AND position('_build_' in c.relname)>0`;
    return { sql, id, owner, options, request, change, name, index, query, stages, migrations };
});

test("managed PostgreSQL index creation recovers an interrupted build, accepts writes and publishes once", async () => {
    await run(
        Effect.gen(function* () {
            const {
                sql,
                id: relationPrefix,
                owner,
                request,
                name,
                index,
                query,
                stages,
            } = yield* onlineIndex;
            const deployment = yield* upgradeFixture(request);
            expect(yield* deployment.status).toMatchObject({
                phase: "preparing",
                managed: { cutover: "atomic" },
            });
            // A transaction which could have edited this exact test table makes
            // PostgreSQL wait after registering its invalid index in the catalog.
            const started = yield* Deferred.make<void>();
            const done = yield* Deferred.make<void>();
            const lock = yield* Effect.forkChild(
                sql.withTransaction(
                    Effect.gen(function* () {
                        yield* sql`LOCK TABLE ${sql(name)} IN ROW EXCLUSIVE MODE`;
                        yield* Deferred.succeed(started, undefined);
                        yield* Deferred.await(done);
                    })
                )
            );
            yield* Deferred.await(started);
            const worker = yield* Effect.forkChild(Effect.exit(deployment.advance()));
            const progress = sql<{ pid: number }>`SELECT p.pid FROM pg_catalog.pg_stat_progress_create_index p
            JOIN pg_catalog.pg_stat_activity a ON a.pid=p.pid
            WHERE p.relid=to_regclass(${name}) AND p.datname=current_database()
            AND p.command='CREATE INDEX CONCURRENTLY' AND p.phase='waiting for writers before build'
            AND a.usename=current_user`;
            let blocked = yield* progress;
            for (let i = 0; !blocked.length && i < 300; i++) {
                yield* Effect.sleep(10);
                blocked = yield* progress;
            }
            expect(blocked).toHaveLength(1);
            yield* owner.storage.transaction((tx) => tx.put("Note", { id: "during", rank: -1 }));
            // Target only this fixture's waiting DDL connection and recheck its
            // relation, owner and exact operation before signalling it.
            const stopped = yield* sql<{ stopped: boolean }>`SELECT pg_cancel_backend(p.pid) AS stopped
            FROM pg_catalog.pg_stat_progress_create_index p JOIN pg_catalog.pg_stat_activity a ON a.pid=p.pid
            WHERE p.pid=${blocked[0]!.pid} AND p.relid=to_regclass(${name})
            AND p.datname=current_database() AND p.command='CREATE INDEX CONCURRENTLY'
            AND p.phase='waiting for writers before build' AND a.usename=current_user`;
            expect(stopped).toEqual([{ stopped: true }]);
            expect(Exit.isFailure(yield* Fiber.join(worker))).toBe(true);
            yield* Deferred.succeed(done, undefined);
            yield* Fiber.join(lock);
            const [invalid] = yield* stages;
            expect(invalid?.valid).toBe(false);
            const { id } = yield* sql<{
                id: string;
            }>`SELECT operation_id AS id FROM ${sql(relationPrefix + "_index_builds")}`.pipe(
                Effect.map((r) => r[0]!)
            );
            const locks = sql`SELECT pid FROM pg_catalog.pg_locks WHERE locktype='advisory' AND objsubid=1
                AND classid::bigint=(hashtextextended(${id},0)>>32 & 4294967295)
                AND objid::bigint=(hashtextextended(${id},0) & 4294967295) AND granted`;
            expect(yield* locks).toEqual([]);
            const retry = yield* upgradeFixture(request);
            expect((yield* retry.advance()).phase).toBe("ready");
            expect(yield* stages).toEqual([{ stage: invalid!.stage, valid: true }]);
            expect((yield* readObjects(owner, query)).rows.map((r) => r.key)).toEqual([
                "during",
                "100",
                "99",
            ]);
            yield* owner.storage.transaction((tx) => tx.put("Note", { id: "later", rank: -2 }));
            const again = yield* upgradeFixture(request);
            const accepted = yield* again.advance({ desired: "active" });
            expect(accepted).toMatchObject({
                phase: "active",
                copiedRows: 0,
                to: { generation: 2 },
                managed: { observed: "active", providerId: id },
            });
            expect(yield* locks).toEqual([]);
            expect(yield* (yield* upgradeFixture(request)).advance()).toEqual(accepted);
            expect(yield* stages).toEqual([]);
            const fresh = yield* ownedFixture({ ...request, expected: accepted.to });
            expect((yield* readObjects(fresh, query)).rows.map((r) => r.key)).toEqual([
                "later",
                "during",
                "100",
            ]);
            const explain = yield* sql.withTransaction(
                Effect.gen(function* () {
                    yield* sql`SET LOCAL enable_seqscan=off`;
                    return yield* sql`EXPLAIN SELECT row_key FROM ${sql(name)} ORDER BY ${sql(index.columns[0]!)},row_key LIMIT 3`;
                })
            );
            expect(JSON.stringify(explain)).toContain(index.name);
        })
    );
}, 30000);

test("managed PostgreSQL changes do not adopt or drop an unrelated index with the same name", async () => {
    await run(
        Effect.gen(function* () {
            const { sql, owner, options, request, index, name, query, stages } = yield* onlineIndex;
            const deployment = yield* upgradeFixture(request);
            expect((yield* deployment.advance()).phase).toBe("ready");
            const { stage } = (yield* stages)[0]!;
            yield* sql`DROP INDEX ${sql(stage)}`;
            // Same relation and same two columns but the wrong order.
            yield* sql`CREATE INDEX ${sql(stage)} ON ${sql(name)} (${sql(index.columns[0]!)} DESC,row_key)`;
            expect((yield* Effect.flip(deployment.advance({ desired: "active" }))).kind).toBe(
                "InvalidConfiguration"
            );
            expect((yield* readModuleState(options.tables, options.namespace))!.layout.generation).toBe(1);
            expect((yield* readObjects(owner, query)).rows[0]?.key).toBe("100");
            expect((yield* Effect.flip(deployment.advance({ desired: "cancelled" }))).kind).toBe(
                "InvalidConfiguration"
            );
            expect(yield* stages).toEqual([{ stage, valid: true }]);
            yield* sql`DROP INDEX ${sql(stage)}`;
            expect((yield* (yield* upgradeFixture(request)).advance()).phase).toBe("cancelled");

            // A collision under the final name makes the atomic rename fail
            // without publishing the new generation or losing the staged index.
            const next = yield* upgradeFixture({ ...request, operationId: "different" });
            expect((yield* next.advance()).phase).toBe("ready");
            yield* sql`CREATE INDEX ${sql(index.name)} ON ${sql(name)} (row_key) WHERE false`;
            expect(Exit.isFailure(yield* Effect.exit(next.advance({ desired: "active" })))).toBe(true);
            expect((yield* readModuleState(options.tables, options.namespace))!.layout.generation).toBe(1);
            expect(yield* stages).toHaveLength(1);
            expect((yield* next.advance({ desired: "cancelled" })).phase).toBe("cancelled");
            expect(yield* stages).toEqual([]);
            expect(yield* sql`SELECT 1 FROM pg_catalog.pg_class WHERE relname=${index.name}`).toHaveLength(1);
        })
    );
});

test("managed PostgreSQL cancellation survives a lost reply and a stale submit cannot rebuild it", async () => {
    await run(
        Effect.gen(function* () {
            const { migrations, request, change, stages, options } = yield* onlineIndex;
            const plan = (yield* migrations.plan(change))!;
            const start = {
                step: change,
                operationId: request.operationId,
                desired: "prepared" as const,
                plan,
            };
            const deployment = yield* upgradeFixture(request);
            expect((yield* deployment.advance()).phase).toBe("ready");
            const crash = yield* upgradeFixture({
                ...request,
                store: {
                    migrations: {
                        ...migrations,
                        reconcile: (input) =>
                            migrations
                                .reconcile(input)
                                .pipe(
                                    Effect.andThen(
                                        Effect.fail(transactionError("Backend", "lost cancellation reply"))
                                    )
                                ),
                    },
                },
            });
            expect(Exit.isFailure(yield* Effect.exit(crash.advance({ desired: "cancelled" })))).toBe(true);
            expect(yield* stages).toEqual([]);
            expect((yield* (yield* upgradeFixture(request)).advance()).phase).toBe("cancelled");
            expect((yield* migrations.reconcile(start)).phase).toBe("cancelled");
            expect(yield* stages).toEqual([]);
            expect((yield* readModuleState(options.tables, options.namespace))!.layout.generation).toBe(1);
        })
    );
});

test("managed PostgreSQL migrations decline a new comparison column before any provider submission", async () => {
    await run(
        Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const id = prefix();
            const tables = yield* make({ prefix: id });
            const migrations = yield* makePostgresMigrations({ prefix: id });
            const { v1 } = notesUpgradeFixture;
            const options = { tables, namespace: "decline", store: { migrations } };
            const source = yield* ownedFixture({ ...options, module: v1 });
            yield* source.storage.transaction((tx) => tx.put("Note", { id: "one", body: "value" }));
            const request = {
                ...options,
                expected: { revision: "1", generation: 1 },
                operationId: "by-body",
                module: {
                    ...v1,
                    indexes: [
                        {
                            kind: "ordered" as const,
                            name: "byBody",
                            objectType: "Note",
                            expressions: [inputPath("body")],
                        },
                    ],
                },
            };
            const deployment = yield* upgradeFixture(request);
            expect((yield* deployment.status).managed).toBeUndefined();
            expect((yield* deployment.advance({ desired: "active" })).phase).toBe("active");
            expect(
                yield* sql`SELECT 1 FROM pg_catalog.pg_class WHERE relname=${id + "_index_builds"}`
            ).toHaveLength(0);
            const current = yield* ownedFixture({ ...options, module: request.module });
            expect(
                (yield* readObjects(
                    current,
                    objectSubset("Note", { orderBy: [{ field: field("body") }], limit: 1 })
                )).rows[0]?.key
            ).toBe("one");
        })
    );
});

test("an ordinary PostgreSQL install rejects a same-name partial index and reuses an exact build", async () => {
    await run(
        Effect.gen(function* () {
            const { sql, request, index, name } = yield* onlineIndex;
            const [first, second] = index.columns;
            yield* sql`CREATE INDEX ${sql(index.name)} ON ${sql(name)} (${sql(first!)},${sql(second!)}) WHERE false`;
            expect(Exit.isFailure(yield* Effect.exit(installModule(request)))).toBe(true);
            expect((yield* readModuleState(request.tables, request.namespace))!.layout.generation).toBe(1);
            yield* sql`DROP INDEX ${sql(index.name)}`;
            yield* sql`CREATE INDEX CONCURRENTLY ${sql(index.name)} ON ${sql(name)} (${sql(first!)},${sql(second!)})`;
            const oid = sql`SELECT to_regclass(${index.name})::oid AS id`;
            const previous = yield* oid;
            expect((yield* installModule(request)).state.layout.generation).toBe(2);
            expect(yield* oid).toEqual(previous);
        })
    );
});

test("managed PostgreSQL reuses the existing string sort key and activates a compound index atomically", async () => {
    await run(
        Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const id = prefix();
            const tables = yield* make({ prefix: id });
            const namespace = "compound";
            const migrations = yield* makePostgresMigrations({ prefix: id });
            const v1 = notesUpgradeFixture.v1;
            const previous = {
                ...v1,
                ontology: {
                    ...v1.ontology,
                    actionTypes: [],
                    objectTypes: v1.ontology.objectTypes.map((oType) => ({
                        ...oType,
                        properties: [
                            ...oType.properties,
                            { name: "priority", displayName: "Priority", type: Type.integer({}) },
                        ],
                    })),
                },
                indexes: [
                    {
                        name: "byBody",
                        kind: "ordered" as const,
                        objectType: "Note",
                        expressions: [inputPath("body")],
                    },
                ],
            };
            const owner = yield* ownedFixture({ tables, namespace, module: previous });
            const input = [
                { id: "a", body: "a", priority: 3 },
                { id: "b", body: "z", priority: 1 },
                { id: "c", body: "a", priority: 1 },
            ];
            yield* owner.storage.transaction((tx) => tx.append("Note", input));
            const request = {
                tables,
                namespace,
                operationId: "priority-and-body",
                expected: { revision: "1", generation: 1 },
                module: {
                    ...previous,
                    indexes: [
                        ...previous.indexes,
                        {
                            name: "next",
                            kind: "ordered" as const,
                            objectType: "Note",
                            expressions: [inputPath("priority"), inputPath("body")],
                        },
                    ],
                },
            };
            const change = yield* planStorageChange(request);
            const relation = compileColumns(id, change.target.columns[0]!, "pg");
            const disrupt = yield* upgradeFixture({
                ...request,
                store: {
                    migrations: {
                        ...migrations,
                        reconcile: (r) =>
                            migrations.reconcile(r).pipe(
                                Effect.tap(() =>
                                    Effect.gen(function* () {
                                        // Lose the staged index after the external response but
                                        // before activation. The provider must recheck the catalog.
                                        const [staged] = yield* sql<{
                                            stage: string;
                                        }>`SELECT c.relname AS stage FROM pg_catalog.pg_index i
                    JOIN pg_catalog.pg_class c ON c.oid=i.indexrelid
                    WHERE i.indrelid=to_regclass(${relation.name}) AND position('_build_' in c.relname)>0`;
                                        yield* sql`DROP INDEX ${sql(staged!.stage)}`;
                                    }).pipe(Effect.orDie)
                                )
                            ),
                    },
                },
            });
            expect((yield* disrupt.status).managed?.cutover).toBe("atomic");
            expect((yield* Effect.flip(disrupt.advance({ desired: "active" }))).kind).toBe(
                "InvalidConfiguration"
            );
            expect((yield* readModuleState(tables, namespace))?.layout.generation).toBe(1);
            const repaired = yield* upgradeFixture({ ...request, store: { migrations } });
            expect((yield* repaired.advance()).phase).toBe("active");
            const current = yield* ownedFixture({ tables, namespace, module: request.module });
            const orderBy = [{ field: field("priority") }, { field: field("body") }];
            expect(
                (yield* readObjects(current, objectSubset("Note", { orderBy, limit: 3 }))).rows.map(
                    (r) => r.key
                )
            ).toEqual(["c", "b", "a"]);
        })
    );
});

test.each([8, 128])(
    "PostgreSQL named domains and arrays agree with pgoutput (budget %i)",
    async (maxParameters) => {
        await run(
            Effect.gen(function* () {
                const sql = yield* SqlClient.SqlClient;
                const id = prefix();
                const namespace = "domain-types";
                const list = (elementType: TypeDef) => Type.list({ elementType });
                const marker = "a'b\\c";
                const status = Type.reference({ name: "Status" });
                const prop = (name: string, type: TypeDef) => ({ name, displayName: name, type });
                const module = makeImplementation(
                    {
                        types: [
                            {
                                name: "Status",
                                id: "stored-state",
                                type: Type.string({
                                    constraint: StringConstraint.enum({
                                        options: [{ value: "ok" }, { value: marker }],
                                    }),
                                }),
                            },
                        ],
                        objectTypes: [
                            {
                                ...ir.objectTypes[0]!,
                                properties: [
                                    prop("id", Type.string({})),
                                    prop("state", status),
                                    prop("states", list(status)),
                                    prop("flags", list(Type.boolean({}))),
                                    prop("names", list(Type.string({}))),
                                    prop("counts", list(Type.integer({}))),
                                    prop("prices", list(Type.double({}))),
                                    prop("large", Type.optional({ type: list(Type.string({})) })),
                                ],
                            },
                        ],
                        functions: [],
                        actionTypes: [],
                        linkTypes: [],
                    },
                    {
                        revision: "1",
                    }
                );
                const tables = yield* make({ prefix: id, maxParameters });
                const schema = yield* installModule({ tables, namespace, module });
                const relation = compileColumns(id, columnLayouts(schema)[0]!, "pg");
                const column = (property: string) =>
                    sql(relation.fields.find((field) => field.field === property)!.column);
                const { capture } = yield* logical(id, relation.name);
                const owner = yield* ownedFixture({ namespace, tables, module, store: { capture } });
                const first = yield* readObjects(owner, objectSubset("Counter"));
                const a = {
                    id: "a",
                    state: marker,
                    states: ["ok", marker],
                    flags: [true, false],
                    names: ["x,y", "NULL", "null", "", " ", '"', "\\", "{X}", "🚀", "\n"],
                    counts: [-123, 0, 2147483647],
                    prices: [0.125, -4e-6],
                    large: ["hidden\0value", "untouched"],
                };
                const b = { id: "a", state: "ok", states: [], flags: [], names: [], counts: [], prices: [] };
                yield* owner.storage.transaction((tx) => tx.put("Counter", a));
                const raw = yield* sql`SELECT pg_typeof(${column("state")})::text AS domain,
            pg_typeof(${column("states")})::text AS sequence,
            pg_typeof(${column("flags")})::text AS flags, pg_typeof(${column("counts")})::text AS counts,
            pg_typeof(${column("prices")})::text AS prices, pg_typeof(${column("names")})::text AS names,
            cardinality(${column("states")}) AS n, ${column("large")} IS NULL AS residual
            FROM ${sql(relation.name)}`;
                const [domain] = relation.domains.keys();
                expect(relation.domains.size).toBe(1);
                expect(raw).toEqual([
                    {
                        domain,
                        sequence: domain + "[]",
                        flags: "boolean[]",
                        counts: "integer[]",
                        prices: "double precision[]",
                        names: "text[]",
                        n: 2,
                        residual: true,
                    },
                ]);
                expect(
                    yield* sql`SELECT col_description(attrelid,attnum) AS label FROM pg_attribute WHERE
            attrelid = to_regclass(${relation.name}) AND attname = ${relation.fields.find((f) => f.field === "state")!.column}`
                ).toEqual([{ label: "state" }]);
                // A direct SQL writer also sees the constraints, for scalars and elements.
                yield* Effect.flip(sql`UPDATE ${sql(relation.name)} SET ${column("state")}='unknown'`);
                yield* Effect.flip(sql`UPDATE ${sql(relation.name)} SET ${column("states")}='{ok,unknown}'`);
                expect(yield* owner.storage.read((tx) => tx.get("Counter", "a"))).toEqual(a);
                yield* owner.storage.transaction((tx) => tx.put("Counter", b));
                expect(yield* owner.storage.read((tx) => tx.get("Counter", "a"))).toEqual(b);
                const page = yield* owner.changes!.pull({ cursor: first.cursor });
                expect(page.commits.map((c) => c.changes)).toEqual(
                    [a, b].map((value) => [{ kind: "put", objectType: "Counter", key: "a", value }])
                );
                expect(
                    yield* tables.query(
                        Table.make({ name: JSON.stringify(["backend", namespace, "journal"]) })
                    )
                ).toHaveLength(0);
            })
        );
    }
);

test("a column format upgrade backfills encoded lists, adopts a domain and retires it atomically", async () => {
    await run(
        Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const prefixId = prefix();
            const tables = yield* make({ prefix: prefixId });
            const table = Table.make<{ id: string; active: boolean; tags: string[]; rank: number }>({
                name: "entry",
                keyField: "id",
            });
            const spec: ColumnLayout = {
                table: table.name,
                primaryKey: "id",
                columns: [
                    { name: "id", id: "id", kind: "string", optional: false },
                    { name: "rank", id: "rank", kind: "integer", optional: false },
                    { name: "active", id: "active", kind: "boolean", optional: false },
                    { name: "tags", id: "tags", kind: "encoded", optional: false },
                ],
                indexes: [],
            };
            // Recreate the first driver's format directly, without invoking the new writer.
            const initial = compileColumns(prefixId, spec, "pg", true);
            const labels = ["first", "a,b", "last"];
            const expected = { id: "abc", active: true, rank: 23, tags: labels };
            const relation = sql(initial.name);
            const metadata = sql(prefixId + "_definitions");
            const column = (name: string) => sql(initial.fields.find((f) => f.field === name)!.column);
            yield* sql`CREATE TABLE ${relation} (table_name TEXT, row_key TEXT PRIMARY KEY,
            data TEXT, projection JSONB, stored_bytes INTEGER, ${column("id")} TEXT, ${column("rank")} INTEGER, ${column("active")} INTEGER)`;
            yield* sql`INSERT INTO ${relation} VALUES (${table.name}, ${keyCode("abc")}, ${encodeValue({ tags: labels })}, '{}', 100, 'abc', 23, 1)`;
            yield* sql`INSERT INTO ${metadata} (table_name,index_name,data) VALUES (${table.name},'',${JSON.stringify(spec)})`;
            expect(yield* tables.get(table, "abc")).toEqual(expected);
            const next: ColumnLayout = {
                ...spec,
                objectType: "Entry",
                columns: spec.columns.map((f) =>
                    f.name === "tags"
                        ? { ...f, element: { kind: "string" } }
                        : f.name === "rank"
                          ? { ...f, domain: { name: "Rank", id: "rank" } }
                          : f
                ),
            };
            const layout = compileColumns(prefixId, next, "pg");
            const [domain] = layout.domains.keys();
            const exists = sql`SELECT to_regtype(${domain!}) IS NOT NULL AS present`;
            yield* Effect.flip(
                tables.transaction((tx) =>
                    tx.prepareColumns!(next).pipe(
                        Effect.andThen(Effect.fail(transactionError("Backend", "abort upgrade")))
                    )
                )
            );
            expect(yield* exists).toEqual([{ present: false }]);
            expect(yield* tables.get(table, "abc")).toEqual(expected);
            yield* tables.transaction((tx) => tx.prepareColumns!(next));
            expect(yield* exists).toEqual([{ present: true }]);
            const tags = sql(layout.fields.find((f) => f.field === "tags")!.column);
            expect(
                yield* sql`SELECT cardinality(${tags}) AS n, ${column("active")} AS active FROM ${relation}`
            ).toEqual([{ n: 3, active: true }]);
            expect(yield* tables.get(table, "abc")).toEqual(expected);
            yield* tables.transaction((tx) => tx.dropColumns!(table.name));
            expect(yield* exists).toEqual([{ present: false }]);
        })
    );
});

test("native PostgreSQL reduces and semijoins requested roots without reading candidate objects", async () => {
    await run(
        Effect.gen(function* () {
            const tables = yield* make({ prefix: prefix() });
            const definition: OntologyIR = {
                ...ir,
                objectTypes: [
                    {
                        ...ir.objectTypes[0]!,
                        properties: [
                            ...ir.objectTypes[0]!.properties,
                            { name: "parent", displayName: "Parent", type: Type.string({}) },
                        ],
                    },
                ],
                actionTypes: [],
            };
            const module = makeImplementation(definition, {
                revision: "1",

                indexes: [
                    {
                        name: "family",
                        kind: "ordered",
                        objectType: "Counter",
                        expressions: [inputPath("parent")],
                    },
                    {
                        name: "size",
                        kind: "ordered",
                        objectType: "Counter",
                        expressions: [inputPath("count")],
                    },
                ],
            });
            const owner = yield* ownedFixture({ namespace: "native", tables, module });
            yield* owner.storage.transaction((tx) =>
                tx.append("Counter", [
                    { id: "a", parent: "outside", count: 4 },
                    { id: "b", parent: "a", count: 5 },
                    { id: "c", parent: "a", count: 8 },
                    { id: "d", parent: "b", count: 2 },
                ])
            );
            const from = (binding: string) => ({ binding, source: { objectType: "Counter" } });
            const document = {
                select: [
                    q.sub("parents", {
                        from: from("p"),
                        where: q.and(
                            q.gt(q.field("p", "count"), q.literal(1)),
                            q.exists({
                                from: from("i"),
                                where: q.and(
                                    q.eq(q.field("i", "parent"), q.field("p", "id")),
                                    q.gt(q.field("i", "count"), q.literal(3))
                                ),
                                select: [],
                            })
                        ),
                        page: { limit: 2 },
                        select: [q.selectField("id", q.field("p", "id"))],
                    }),
                    q.sub("totals", {
                        from: from("t"),
                        groupBy: {
                            binding: "g",
                            keys: [{ name: "key", expression: q.field("t", "parent") }],
                        },
                        where: q.gte(q.field("t", "count"), q.literal(2)),
                        orderBy: [{ expression: q.field("g", "key") }],
                        select: [
                            q.selectField("parent", q.field("g", "key")),
                            q.selectField(
                                "count",
                                q.count(undefined, { where: q.gt(q.field("t", "count"), q.literal(4)) })
                            ),
                            q.selectField(
                                "avg",
                                q.avg(q.field("t", "count"), {
                                    where: q.lt(q.field("t", "count"), q.literal(8)),
                                })
                            ),
                            q.selectField("sum", q.sum(q.field("t", "count"))),
                        ],
                    }),
                ],
            };
            const result = yield* owner.storage.read((tx) =>
                executeQuery(document, {
                    reader: {
                        ir: definition,
                        semijoin: tx.semijoin,
                        aggregate: tx.aggregate,
                        loadSubset: () => Effect.die("Expected both operations to run inside PostgreSQL"),
                    },
                })
            );
            expect(result.value).toEqual({
                parents: [{ id: "a" }],
                totals: [
                    { parent: "a", count: 2, avg: 5, sum: 13 },
                    { parent: "b", count: 0, avg: 2, sum: 2 },
                    { parent: "outside", count: 0, avg: 4, sum: 4 },
                ],
            });
            expect(yield* queryData(owner, document)).toEqual(result.value);
        })
    );
});

const sharedSlot = Effect.fnUntraced(function* (
    id: string,
    relation = id + "_rows",
    maxCommits = 2,
    maxMessages = 10000
) {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE ${sql(relation)} REPLICA IDENTITY FULL`;
    const { slot, publication } = yield* logical(id, relation);
    const config = { prefix: id, slot, publication, maxMessages, maxCommits };
    const manager = yield* makePostgresReplicationManager(config);
    const capture = yield* makePostgresCapture({ ...config, mode: "shared" });
    const position = sql<{ confirmed: string; saved: string }>`
        SELECT s.confirmed_flush_lsn::text AS confirmed, r.saved::text AS saved
        FROM pg_replication_slots s JOIN party_stack_replay_slots r ON r.slot=s.slot_name
        WHERE s.slot_name=${slot}`.pipe(Effect.map((rows) => rows[0]!));
    return { config, manager, capture, position };
});

test("a shared slot persists only tagged commits, distinguishes lag from retention and never advances on reads", async () => {
    await run(
        Effect.gen(function* () {
            const id = prefix();
            const tables = yield* make({ prefix: id });
            const { config, manager, capture, position } = yield* sharedSlot(id);
            const open = (namespace: string) => ownedFixture({ namespace, tables, ir, store: { capture } });
            const one = yield* open("one"),
                two = yield* open("two");
            const a = yield* readObjects(one, objectSubset("Counter")),
                b = yield* readObjects(two, objectSubset("Counter"));
            const initial = yield* position;
            const put = (count: number) =>
                one.storage.transaction((tx) => tx.put("Counter", { id: "a", count }));
            yield* one.storage.transaction((tx) =>
                Effect.gen(function* () {
                    yield* tx.put("Counter", { id: "a", count: 1234567 });
                    yield* tx.put("Counter", { id: "a", count: 1 });
                })
            );
            yield* two.storage.transaction((tx) => tx.put("Counter", { id: "private-other", count: 8 }));
            const read = one.changes!.pull({ cursor: a.cursor });
            expect((yield* Effect.flip(read)).retryable).toBe(true);
            expect(yield* position).toEqual(initial);
            const next = yield* manager.step;
            expect(next.commits).toBe(2);
            const advanced = yield* position;
            expect(advanced.confirmed).not.toBe(initial.confirmed);
            expect(advanced.confirmed).toBe(advanced.saved);
            const first = yield* read;
            expect(first.commits.map((c) => c.changes)).toEqual([
                [{ kind: "put", objectType: "Counter", key: "a", value: { id: "a", count: 1 } }],
            ]);
            expect(yield* read).toEqual(first);
            expect(yield* position).toEqual(advanced);
            const sql = yield* SqlClient.SqlClient;
            const spooled = yield* sql<{
                payload: string;
            }>`SELECT payload FROM ${sql(id + "_replay_commits")}`;
            expect(spooled).toHaveLength(2);
            expect(spooled.filter((r) => r.payload.includes("private-other"))).toHaveLength(1);
            expect(spooled.every((r) => !r.payload.includes('count\\":1234567'))).toBe(true);
            yield* put(2);
            yield* one.storage.transaction((tx) => tx.delete("Counter", "a"));
            const other = yield* makePostgresReplicationManager(config);
            const passes = yield* Effect.all([manager.step, other.step], { concurrency: "unbounded" });
            expect(passes.reduce((n, p) => n + p.commits, 0)).toBe(2);
            expect((yield* Effect.flip(read)).kind).toBe("HistoryExpired");
            const more = yield* one.changes!.pull({ cursor: first.cursor });
            expect(more.commits.map((c) => c.changes)).toEqual([
                [{ kind: "put", objectType: "Counter", key: "a", value: { id: "a", count: 2 } }],
                [{ kind: "delete", objectType: "Counter", key: "a" }],
            ]);
            const reopened = yield* Effect.scoped(
                Effect.gen(function* () {
                    const db = yield* make({ prefix: id });
                    const fresh = yield* makePostgresCapture({ ...config, mode: "shared" });
                    const owner = yield* ownedFixture({
                        namespace: "two",
                        tables: db,
                        ir,
                        store: { capture: fresh },
                    });
                    return yield* owner.changes!.pull({ cursor: b.cursor });
                })
            ).pipe(Effect.provide(layer()));
            expect(reopened.commits.map((c) => c.changes)).toMatchObject([
                [{ key: "private-other", value: { count: 8 } }],
            ]);
            expect((yield* manager.step).commits).toBe(0);
            expect(yield* sql`SELECT revision FROM ${sql(id + "_replay_commits")}`).toHaveLength(3);
        })
    );
}, 30000);

test("a shared slot survives rollback before staging and a crash after staging but before WAL acknowledgement", async () => {
    await run(
        Effect.gen(function* () {
            const id = prefix();
            const tables = yield* make({ prefix: id });
            const { config, manager, capture, position } = yield* sharedSlot(id, undefined, 10);
            const owner = yield* ownedFixture({ namespace: "crash", tables, ir, store: { capture } });
            const before = yield* readObjects(owner, objectSubset("Counter"));
            expect((yield* manager.step).commits).toBe(0);
            const original = yield* position;
            const sql = yield* SqlClient.SqlClient;
            const testTable = sql(id + "_replay_commits");
            // Force the server to abort a staged batch after decoding the WAL.
            yield* sql`ALTER TABLE ${testTable} ADD CONSTRAINT abort_stage CHECK (FALSE)`;
            yield* owner.storage.transaction((tx) =>
                tx.append(
                    "Counter",
                    Array.from({ length: 20 }, (_, i) => ({ id: "r" + i, count: i }))
                )
            );
            expect(Exit.isFailure(yield* Effect.exit(manager.step))).toBe(true);
            expect(yield* position).toEqual(original);
            expect(yield* sql`SELECT source FROM ${testTable}`).toHaveLength(0);
            yield* sql`ALTER TABLE ${testTable} DROP CONSTRAINT abort_stage`;

            // Lose the result of the first COMMIT. There is no application hook
            // between the checkpoint and acknowledgement in the manager.
            let crash = false;
            const client = new Proxy(sql, {
                get(target, property) {
                    if (property !== "withTransaction") return Reflect.get(target, property);
                    return <A, E, R>(action: Effect.Effect<A, E, R>) =>
                        target
                            .withTransaction(action)
                            .pipe(
                                Effect.tap(() =>
                                    crash
                                        ? Effect.fail(transactionError("Backend", "Crash after commit."))
                                        : Effect.void
                                )
                            );
                },
            });
            const interrupted = yield* makePostgresReplicationManager(config).pipe(
                Effect.provideService(SqlClient.SqlClient, client)
            );
            crash = true;
            expect(Exit.isFailure(yield* Effect.exit(interrupted.step))).toBe(true);
            const gap = yield* position;
            expect(gap.saved).not.toBe(original.saved);
            expect(gap.confirmed).toBe(original.confirmed);
            const page = yield* owner.changes!.pull({ cursor: before.cursor });
            expect(page.commits).toHaveLength(1);
            expect(page.commits[0]!.changes).toHaveLength(20);
            expect(yield* position).toEqual(gap);

            const recovered = yield* Effect.flatMap(
                makePostgresReplicationManager(config),
                (m) => m.step
            ).pipe(Effect.provide(layer()));
            expect(recovered.commits).toBe(0);
            expect(yield* position).toEqual({ saved: gap.saved, confirmed: gap.saved });
            expect(yield* owner.changes!.pull({ cursor: before.cursor })).toEqual(page);
            expect(yield* sql`SELECT source FROM ${testTable}`).toHaveLength(1);
            expect(
                yield* sql.withTransaction(Effect.exit(manager.step)).pipe(Effect.map(Exit.isFailure))
            ).toBe(true);
        })
    );
}, 30000);

test("a shared slot reconstructs typed rows with unchanged large TOAST values and a one-message target", async () => {
    await run(
        Effect.gen(function* () {
            const id = prefix(),
                namespace = "shared-typed";
            const tables = yield* make({ prefix: id });
            const module = notesUpgradeFixture.contentAndPins;
            const schema = yield* installModule({ tables, namespace, module });
            const relation = compileColumns(id, columnLayouts(schema)[0]!, "pg");
            const { manager, capture } = yield* sharedSlot(id, relation.name, 10, 1);
            const owner = yield* ownedFixture({ namespace, tables, module, store: { capture } });
            const before = yield* readObjects(owner, objectSubset("Note"));
            const initial = {
                id: "a",
                content: Array.from(
                    { length: 1000 },
                    (_, i) => i.toString(16) + "/" + (i ** 3).toString(32)
                ).join(","),
                pinned: false,
            };
            yield* owner.storage.transaction((tx) => tx.put("Note", initial));
            yield* owner.storage.transaction((tx) => tx.put("Note", { ...initial, pinned: true }));
            yield* owner.storage.transaction((tx) => tx.delete("Note", "a"));
            for (let i = 0; i < 3; i++) {
                const next = yield* manager.step;
                expect(next.commits).toBe(1);
                expect(next.messages).toBeGreaterThan(1);
            }
            const page = yield* owner.changes!.pull({ cursor: before.cursor });
            expect(page.commits.map((c) => c.changes)).toEqual([
                [{ kind: "put", objectType: "Note", key: "a", value: initial }],
                [{ kind: "put", objectType: "Note", key: "a", value: { ...initial, pinned: true } }],
                [{ kind: "delete", objectType: "Note", key: "a" }],
            ]);
        })
    );
}, 30000);

test("a shared slot rejects a conflicting owner, publication drift, outside advancement and nested pumps", async () => {
    await run(
        Effect.gen(function* () {
            const id = prefix();
            const tables = yield* make({ prefix: id });
            const { manager, capture, config } = yield* sharedSlot(id);
            const sql = yield* SqlClient.SqlClient;
            const options = { namespace: "fence", tables, ir, store: { capture } };
            const owner = yield* ownedFixture(options);
            const first = yield* manager.status;
            expect(first.checkpoint).toBe(first.confirmed);
            expect(first.lagBytes).toBeGreaterThanOrEqual(0);
            expect(first.retainedWalBytes).toBeGreaterThanOrEqual(first.lagBytes);
            for (const other of [
                { prefix: prefix() },
                { maxCommits: 100 },
                { maxMessages: 0 },
                { pollMs: -1 },
            ])
                expect(
                    Exit.isFailure(
                        yield* Effect.exit(makePostgresReplicationManager({ ...config, ...other }))
                    )
                ).toBe(true);
            expect(Exit.isFailure(yield* Effect.exit(sql.withTransaction(manager.step)))).toBe(true);
            yield* sql`ALTER TABLE ${sql(id + "_rows")} REPLICA IDENTITY DEFAULT`;
            expect(Exit.isFailure(yield* Effect.exit(ownedFixture(options)))).toBe(true);
            yield* sql`ALTER TABLE ${sql(id + "_rows")} REPLICA IDENTITY FULL`;
            yield* owner.storage.transaction((tx) => tx.put("Counter", { id: "a", count: 1 }));
            yield* sql`SELECT end_lsn::text FROM pg_replication_slot_advance(${config.slot},pg_current_wal_flush_lsn())`;
            expect(Exit.isFailure(yield* Effect.exit(manager.status))).toBe(true);
            expect(Exit.isFailure(yield* Effect.exit(manager.step))).toBe(true);
            expect(Exit.isFailure(yield* Effect.exit(makePostgresReplicationManager(config)))).toBe(true);
        })
    );
}, 30000);

test("a shared slot can run in a scoped worker and recover after an interrupted reader", async () => {
    await run(
        Effect.gen(function* () {
            const id = prefix();
            const tables = yield* make({ prefix: id });
            const { capture, config } = yield* sharedSlot(id);
            const owner = yield* ownedFixture({ namespace: "worker", tables, ir, store: { capture } });
            const before = yield* readObjects(owner, objectSubset("Counter"));
            const put = (count: number) =>
                owner.storage.transaction((tx) => tx.put("Counter", { id: "job", count }));
            const request = owner.changes!.pull({ cursor: before.cursor });
            const wait = (size: number) =>
                Effect.gen(function* () {
                    for (let n = 0; n < 100; n++) {
                        const result = yield* Effect.exit(request);
                        if (Exit.isSuccess(result) && result.value.commits.length === size)
                            return result.value;
                        yield* Effect.sleep(10);
                    }
                    return yield* Effect.die("Timed out reading the shared replay log.");
                });
            yield* Effect.scoped(
                Effect.gen(function* () {
                    const worker = yield* makePostgresReplicationManager({ ...config, pollMs: 5 });
                    yield* Effect.forkScoped(worker.run);
                    yield* put(1);
                    expect((yield* wait(1)).commits[0]?.changes).toMatchObject([{ value: { count: 1 } }]);
                })
            );
            yield* put(2);
            const manager = yield* makePostgresReplicationManager(config);
            yield* manager.step;
            expect((yield* wait(2)).commits[1]?.changes).toMatchObject([{ value: { count: 2 } }]);
        })
    );
}, 30000);

test("a concurrent PostgreSQL build uses the nullable value column and serves pages across the missing bucket", async () => {
    await run(
        Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const id = prefix();
            const tables = yield* make({ prefix: id });
            const namespace = "optional-build";
            const module = notesUpgradeFixture.notes("1", "rank", Type.optional({ type: Type.integer({}) }));
            const options = {
                namespace,
                tables,
                store: { migrations: yield* makePostgresMigrations({ prefix: id }) },
            };
            const owner = yield* ownedFixture({ ...options, module });
            const data = Array.from({ length: 1000 }, (_, n) => ({
                id: String(n).padStart(4, "0"),
                ...(n % 5 ? { rank: (n % 21) - 10 } : {}),
            }));
            yield* owner.storage.transaction((tx) => tx.append("Note", data));
            const request = {
                ...options,
                expected: { revision: "1", generation: 1 },
                operationId: "rank-online",
                module: {
                    ...module,
                    indexes: [
                        {
                            name: "sort",
                            objectType: "Note",
                            kind: "ordered" as const,
                            expressions: [inputPath("rank")],
                        },
                    ],
                },
            };
            const step = yield* planStorageChange(request);
            const columns = compileColumns(id, step.target.columns[0]!, "pg");
            const index = columns.indexes.get("sort")!;
            const column = index.columns[0]!;
            expect(column).toMatch(/^c_/);
            expect(index.nullsFirst).toEqual([column]);
            const job = yield* upgradeFixture(request);
            expect((yield* job.advance()).managed?.observed).toBe("ready");
            yield* owner.storage.transaction((tx) => tx.put("Note", { id: "late" }));
            data.push({ id: "late" });
            const activated = yield* job.advance({ desired: "active" });
            expect(activated.phase).toBe("active");
            const current = yield* ownedFixture({ ...request, expected: activated.to });
            const orderBy = [{ field: field("rank") }];
            const expected = applyQuery(
                data.map((value) => ({ key: value.id, value })),
                { orderBy }
            );
            for (const n of [0, 192, 200, 201, 539, 990]) {
                const row = expected[n]!;
                const window = { orderBy, after: { key: row.key, values: [row.value.rank] }, limit: 17 };
                const selected = yield* readObjects(current, objectSubset("Note", window));
                expect(selected.rows).toEqual(expected.slice(n + 1, n + 18));
            }
            const plan = yield* sql.withTransaction(
                Effect.gen(function* () {
                    yield* sql`SET LOCAL enable_seqscan=off`;
                    return yield* sql`EXPLAIN SELECT row_key FROM ${sql(columns.name)} ORDER BY ${sql(column)} ASC NULLS FIRST,row_key LIMIT 25`;
                })
            );
            expect(JSON.stringify(plan)).toContain(index.name);
            expect(JSON.stringify(plan)).not.toContain("Sort Key");
        })
    );
}, 30000);

test("two namespaces share a slot while only one changes its active module and physical generation", async () => {
    await run(
        Effect.gen(function* () {
            const id = prefix();
            const tables = yield* make({ prefix: id });
            const sql = yield* SqlClient.SqlClient;
            const { v1, contentAndPins } = notesUpgradeFixture;
            const stage = Effect.fnUntraced(function* (namespace: string) {
                const schema = yield* installModule({ namespace, tables, module: v1 });
                return compileColumns(id, columnLayouts(schema)[0]!, "pg").name;
            });
            const a = yield* stage("one");
            const b = yield* stage("two");
            const { config, capture, manager } = yield* sharedSlot(id, a, 12);
            const publish = (table: string) =>
                Effect.gen(function* () {
                    yield* sql`ALTER TABLE ${sql(table)} REPLICA IDENTITY FULL`;
                    yield* sql`ALTER PUBLICATION ${sql(config.publication)} ADD TABLE ${sql(table)}`;
                });
            yield* publish(b);
            const store = { capture };
            const first = yield* ownedFixture({ namespace: "one", tables, module: v1, store });
            const second = yield* ownedFixture({ namespace: "two", tables, module: v1, store });
            const all = objectSubset("Note");
            const before = yield* readObjects(second, all);
            // Reuse both a primary key and an invocation ID across the two partitions.
            const create = (body: string) => ({ id: "same", name: "create", parameters: { id: "a", body } });
            yield* first.applyAction(create("alpha"));
            yield* second.applyAction(create("beta"));
            expect((yield* manager.step).commits).toBe(2);
            const deployment = {
                namespace: "one",
                tables,
                store,
                expected: { revision: v1.revision, generation: 1 },
                module: contentAndPins,
                operationId: "only-one",
            };
            const target = compileColumns(
                id,
                (yield* planStorageChange(deployment)).target.columns[0]!,
                "pg"
            );
            const job = yield* upgradeFixture(deployment);
            expect((yield* job.advance({ limit: 1 })).phase).toBe("catchingUp");
            yield* first.storage.transaction((tx) => tx.put("Note", { id: "a", body: "alpha2" }));
            yield* second.storage.transaction((tx) => tx.put("Note", { id: "a", body: "beta2" }));
            expect((yield* manager.step).commits).toBe(2);
            expect((yield* job.advance()).phase).toBe("ready");
            expect((yield* Effect.flip(job.advance({ desired: "active" }))).kind).toBe(
                "InvalidConfiguration"
            );
            // The unrelated namespace keeps serving while the target is missing.
            yield* second.storage.transaction((tx) => tx.put("Note", { id: "a", body: "beta3" }));
            yield* publish(target.name);
            const resumed = yield* upgradeFixture({ ...deployment, tables: yield* make({ prefix: id }) });
            expect((yield* resumed.advance({ desired: "active" })).phase).toBe("active");
            const current = yield* ownedFixture({ namespace: "one", tables, module: contentAndPins, store });
            expect((yield* Effect.flip(readObjects(first, all))).kind).toBe("SchemaMismatch");
            const start = yield* readObjects(current, all);
            expect(start.rows.map((r) => r.value)).toEqual([{ id: "a", content: "alpha2", pinned: false }]);
            expect((yield* readObjects(second, all)).rows.map((r) => r.value)).toEqual([
                { id: "a", body: "beta3" },
            ]);
            const edited = { id: "a", content: "alpha3", pinned: true };
            yield* current.storage.transaction((tx) => tx.put("Note", edited));
            const restart = yield* makePostgresReplicationManager(config);
            expect((yield* restart.step).commits).toBe(2);
            const stream = yield* current.changes!.pull({ cursor: start.cursor });
            expect(stream.commits.map((c) => c.changes)).toEqual([
                [{ kind: "put", objectType: "Note", key: "a", value: edited }],
            ]);
            const other = yield* second.changes!.pull({ cursor: before.cursor });
            expect(other.commits.map((c) => c.changes)).toEqual(
                ["beta", "beta2", "beta3"].map((body) => [
                    { kind: "put", objectType: "Note", key: "a", value: { id: "a", body } },
                ])
            );
        })
    );
}, 30000);

test("a checked projection previews only the selected page, rolls back a failed install, then agrees with the repaired deployment", async () => {
    await run(
        Effect.gen(function* () {
            const tables = yield* make({ prefix: prefix() });
            const namespace = "checked-cast";
            const config = { namespace, tables };
            const previous = s.ontology({
                objectTypes: {
                    Task: s.objectType({
                        properties: { id: s.string(), rank: s.string() },
                        primaryKey: "id",
                    }),
                },
            });
            const next = s.ontology({
                objectTypes: {
                    Task: s.objectType({
                        properties: { id: s.string(), rank: s.integer(), pinned: s.boolean() },
                        primaryKey: "id",
                    }),
                },
            });
            const source = buildModule({ ontology: previous });
            const target = buildModule({
                ontology: next,
                migrations: [
                    generateMigration(previous, next, {
                        objects: {
                            Task: (t) => ({ id: t.id, rank: cast(t.rank, "integer"), pinned: false }),
                        },
                    }),
                ],
            });
            const before = yield* deployFixture(source, config);
            const owner = yield* before.open;
            const add = (id: string, rank: string) =>
                owner.storage.transaction((tx) => tx.put("Task", { id, rank }));
            yield* add("a", "008");
            yield* add("b", "9x");
            const step = compileUpgradePlan(target.manifest, source.manifest).steps[0]!;
            expect(yield* queryData(owner, previewMigration(step, "Task", { limit: 1 }))).toEqual({
                Task: [{ id: "a", rank: 8, pinned: false }],
            });
            const preview = previewMigration(step, "Task");
            expect((yield* Effect.flip(queryData(owner, preview))).kind).toBe("InvalidRequest");
            const install = deployFixture(target, { ...config, expected: revisionGuard(before.state) });
            expect((yield* Effect.flip(install)).kind).toBe("InvalidConfiguration");
            expect(yield* readModuleState(tables, namespace)).toEqual(before.state);
            expect((yield* readObjects(owner, objectSubset("Task"))).rows.map((r) => r.value)).toEqual([
                { id: "a", rank: "008" },
                { id: "b", rank: "9x" },
            ]);
            yield* add("b", "-0000000000009");
            const expected = yield* queryData(owner, preview);
            const after = yield* install;
            const active = yield* after.open;
            expect((yield* readObjects(active, objectSubset("Task"))).rows.map((r) => r.value)).toEqual(
                expected.Task
            );
            expect((yield* Effect.flip(before.open)).kind).toBe("SchemaMismatch");
            expect((yield* Effect.flip(deployFixture(source, config))).kind).toBe("SchemaMismatch");
        })
    );
}, 30000);

test("two transactions releasing the last owners of one instance cannot strand its private inputs", async () => {
    await run(
        Effect.gen(function* () {
            const tables = yield* make({ prefix: prefix() });
            const resource = adapter("directory", { imports: { version: s.string() }, run: "example" });
            const ir = s.ontology({
                id: "app",
                objectTypes: {
                    Entry: s.objectType({
                        primaryKey: "id",
                        properties: { id: s.string(), data: s.ontologyReference() },
                    }),
                },
                actionTypes: ({ createObject }) => ({
                    add: s.actionType({
                        parameters: { version: s.string() },
                        program: ({ version }) => [
                            createObject("Entry", {
                                id: version,
                                data: createOntology(resource, { version }),
                            }),
                        ],
                    }),
                }),
            });
            const owner = yield* ownedFixture({
                tables,
                namespace: "directory",
                ir,
                history: { maxCommits: 0 },
                instanceParameters: new Map([
                    [
                        "directory",
                        {
                            inputs: {
                                imports: [{ name: "version", displayName: "version", type: s.string().ir }],
                                types: [],
                                objectKeys: {},
                            },
                        },
                    ],
                ]),
            });
            yield* owner.applyAction({ id: "first", name: "add", parameters: { version: "first" } });
            const entry = yield* owner.storage.read((tx) => tx.get("Entry", "first"));
            const ref = entry!.data as OntologyReference;
            yield* owner.storage.transaction((tx) => tx.put("Entry", { id: "second", data: ref }));
            const ready = yield* Deferred.make<void>();
            let arrived = 0;
            const remove = (id: string) =>
                owner.storage.transaction((tx) =>
                    Effect.gen(function* () {
                        yield* tx.delete("Entry", id);
                        if (++arrived === 2) yield* Deferred.succeed(ready, undefined);
                        yield* Deferred.await(ready);
                    })
                );
            yield* Effect.all([remove("first"), remove("second")], { concurrency: 2 }).pipe(
                Effect.timeout("10 seconds")
            );
            expect(yield* Effect.isFailure(owner.instanceInputs!(ref))).toBe(true);
            expect(yield* owner.storage.read((tx) => tx.loadSubset("Entry"))).toEqual([]);
        })
    );
}, 20000);
