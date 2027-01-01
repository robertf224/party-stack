import { it } from "@effect/vitest";
import { Type, type QueryDocument } from "@party-stack/ontology-spec";
import * as q from "@party-stack/ontology-spec/query/ir";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Table, transactionMode } from "@party-stack/ontology-storage/tables";
import { notesUpgradeFixture } from "@party-stack/ontology-storage/testing";
import { Effect, Stream } from "effect";
import { Temporal } from "temporal-polyfill";
import { expect } from "vitest";
import { BackendError } from "./errors.js";
import { CurrentExecutionContext } from "./policy.js";
import {
    queryData,
    readObjects,
    liveQuery,
    structuralQueryKey,
    resultChanges,
    executeQuery,
} from "./query.js";
import { objectSubset } from "./subset.js";
import { ownedFixture } from "./testing.js";
import type { OwnedReadTransaction } from "./owned.js";

const { v1, contentAndPins } = notesUpgradeFixture;
const ir = v1.ontology;
const key = { name: "key", displayName: "Key", type: Type.string({}) };
const inputDoc: QueryDocument = {
    inputs: [key],
    select: [
        q.sub("matches", {
            from: { binding: "n", source: { objectType: "Note" } },
            where: q.eq(q.field("n", "id"), q.input("key")),
            select: [q.selectField("text", q.field("n", "body"))],
        }),
        q.selectField("echo", q.input("key")),
    ],
};
const row = { id: "a", body: "old" };
const create = { id: "seed", name: "create", parameters: row };
const namespace = "store";
const request = { inputs: { key: "a" } };
const value = { matches: [{ text: "old" }], echo: "a" };

it.effect(
    "the planner offers a validated document in its caller's snapshot, retaining no inputs across plans",
    () =>
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const offers: QueryDocument[] = [];
            const reads: unknown[] = [];
            let stale: OwnedReadTransaction | undefined;
            const owner = yield* ownedFixture({
                tables,
                namespace,
                ir,
                context: { user: "default" },
                store: {
                    capabilityKey: structuralQueryKey,
                    supports: (doc) => {
                        offers.push(doc);
                        return { execute: "exact" };
                    },
                    execute: (doc, { tx, context, inputs, readLimits }) =>
                        Effect.gen(function* () {
                            expect(yield* transactionMode(tables)).toBe("readonly");
                            expect(doc.select).toHaveLength(2);
                            reads.push({ context, inputs, readLimits });
                            stale = tx;
                            const note = yield* tx.get("Note", String(inputs!.key));
                            return { matches: note ? [{ text: note.body }] : [], echo: inputs!.key };
                        }),
                },
            });
            yield* owner.applyAction(create);
            const readLimits = { maxOverfetchFactor: 2, maxUnboundedRows: 42 };
            expect(yield* queryData(owner, inputDoc, { ...request, readLimits })).toEqual(value);
            expect(
                yield* queryData(owner, inputDoc, { inputs: { key: "b" } }).pipe(
                    Effect.provideService(CurrentExecutionContext, { user: "request" })
                )
            ).toEqual({ matches: [], echo: "b" });
            expect(offers).toHaveLength(1);
            expect(reads).toEqual([
                { context: { user: "default" }, inputs: { key: "a" }, readLimits },
                { context: { user: "request" }, inputs: { key: "b" }, readLimits: undefined },
            ]);
            expect((yield* Effect.result(stale!.get("Note", "a")))._tag).toBe("Failure");
            expect((yield* Effect.flip(queryData(owner, inputDoc, { inputs: { key: 3 } }))).kind).toBe(
                "InvalidRequest"
            );
            // A projected result is never coverage, even when a store accepts every document.
            expect(yield* readObjects(owner, objectSubset("Note"))).toMatchObject({
                rows: [{ key: "a", value: row }],
                complete: true,
                cursor: expect.any(String),
            });
            expect(reads).toHaveLength(2);
        })
);

it.effect("reusing one query Effect gives each execution its own scoped transaction", () =>
    Effect.gen(function* () {
        const tables = yield* Memory.make();
        const handles = new Set<OwnedReadTransaction>();
        const owner = yield* ownedFixture({
            tables,
            namespace,
            ir,
            store: {
                execute(_fragment, { tx, inputs, context }) {
                    handles.add(tx);
                    // Compose the read synchronously. Its Effect must only run
                    // inside this execution's snapshot.
                    const lookup = tx.get("Note", String(inputs!.key));
                    return Effect.gen(function* () {
                        yield* Effect.yieldNow;
                        const note = yield* lookup;
                        return { matches: [{ text: note?.body }], echo: context?.user };
                    });
                },
            },
        });
        yield* owner.applyAction(create);
        const read = queryData(owner, inputDoc, request);
        const users = ["u1", "u2", "u3"];
        const result = yield* Effect.forEach(
            users,
            (user) => read.pipe(Effect.provideService(CurrentExecutionContext, { user })),
            { concurrency: "unbounded" }
        );
        expect(result).toEqual(users.map((echo) => ({ ...value, echo })));
        expect(handles.size).toBe(users.length);
        for (const tx of handles)
            expect((yield* Effect.flip(tx.get("Note", "a"))).kind).toBe("InvalidRequest");
    })
);

it.effect("a native projection leaves lazy index work to the roots the store actually declines", () =>
    Effect.gen(function* () {
        const tables = yield* Memory.make();
        const note = Table.make({
            name: JSON.stringify(["ontology", namespace, "object", "Note"]),
            keyField: "id",
        });
        const root = (alias: string, column: string) =>
            q.sub(alias, {
                from: { binding: "n", source: { objectType: "Note" } },
                where: q.eq(q.field("n", column), q.input("key")),
                select: [q.selectField("id", q.field("n", "id"))],
            });
        const body = root("bodyMatches", "body");
        const byId = root("byId", "id");
        const doc = { ...inputDoc, select: [body] };
        const owner = yield* ownedFixture({
            tables,
            namespace,
            ir,
            store: {
                execute: (fragment, { tx, inputs }) =>
                    fragment.select.length === 1 && fragment.select[0] === body
                        ? Effect.gen(function* () {
                              expect(yield* transactionMode(tables)).toBe("readonly");
                              return (yield* executeQuery(fragment, { reader: { ir, ...tx }, inputs })).value;
                          })
                        : undefined,
            },
        });
        yield* owner.applyAction(create);
        const before = yield* tables.indexes(note);
        expect(before).toEqual([]);
        expect(yield* queryData(owner, doc, { inputs: { key: "old" } })).toEqual({
            bodyMatches: [{ id: "a" }],
        });
        expect(yield* tables.indexes(note)).toEqual(before);
        expect(yield* queryData(owner, { ...doc, select: [body, byId] }, request)).toEqual({
            bodyMatches: [],
            byId: [{ id: "a" }],
        });
        expect(yield* tables.indexes(note)).toEqual(before);
        // A request the same store declines uses ordinary index planning.
        expect(yield* queryData(owner, { ...doc, select: [root("other", "body")] }, request)).toEqual({
            other: [],
        });
        expect(yield* tables.indexes(note)).toMatchObject([{ field: { path: ["body"] } }]);
    })
);

it.effect("declining a multi-root query splits only independent roots, retaining residual evaluation", () =>
    Effect.gen(function* () {
        const tables = yield* Memory.make();
        const offered: string[] = [];
        const accepted: string[] = [];
        const owner = yield* ownedFixture({
            tables,
            namespace,
            ir,
            store: {
                supports: (doc) => {
                    const roots = doc.select
                        .map((root) => (root.kind === "selectCase" ? "case" : root.value.name))
                        .join(",");
                    offered.push(roots);
                    // An inexact scan is not a projection. The shared evaluator must
                    // supply the echo root and its input validation.
                    return {
                        execute: roots === "echo" ? "inexact" : roots === "matches" ? "exact" : "unsupported",
                    };
                },
                execute: (doc, { tx, inputs }) =>
                    Effect.gen(function* () {
                        expect(yield* transactionMode(tables)).toBe("readonly");
                        accepted.push("matches");
                        return (yield* executeQuery(doc, { reader: { ir, ...tx }, inputs })).value;
                    }),
            },
        });
        yield* owner.applyAction(create);
        expect(yield* queryData(owner, inputDoc, request)).toEqual(value);
        expect(offered).toEqual(["matches,echo", "matches", "echo"]);
        expect(accepted).toEqual(["matches"]);
    })
);

it.effect(
    "a store may decline a plan synchronously, but accepted work is never retried by another engine",
    () =>
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const failure = new BackendError({
                operation: "native",
                kind: "Unavailable",
                message: "The store disconnected.",
                retryable: true,
            });
            let attempts = 0;
            const owner = yield* ownedFixture({
                tables,
                namespace,
                ir,
                store: {
                    execute: (doc) => {
                        attempts++;
                        return doc.select.length > 1 ? undefined : Effect.fail(failure);
                    },
                },
            });
            expect(yield* Effect.flip(queryData(owner, inputDoc, request))).toBe(failure);
            expect(attempts).toBeGreaterThan(1);
            expect(attempts).toBeLessThanOrEqual(3);
        })
);

it.effect(
    "native live results are independent of finite support, scoped, validated, and fenced at activation",
    () =>
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            let opened = 0,
                closed = 0,
                selected = 0;
            const owner = yield* ownedFixture({
                namespace,
                tables,
                module: v1,
                store: {
                    supports: () => ({ execute: "unsupported" }),
                    liveQuery(doc, settings) {
                        if (doc.select.length !== 2) return;
                        selected++;
                        return Stream.unwrap(
                            Effect.gen(function* () {
                                expect(yield* transactionMode(tables)).toBeUndefined();
                                expect(settings?.inputs).toEqual({ key: "a" });
                                opened++;
                                yield* Effect.addFinalizer(() =>
                                    Effect.sync(() => {
                                        closed++;
                                    })
                                );
                                return Stream.make(resultChanges()(value));
                            })
                        );
                    },
                },
            });
            yield* owner.applyAction(create);
            const stream = liveQuery(owner, ir, inputDoc, request);
            expect(opened).toBe(0);
            expect(yield* Stream.runHead(stream)).toMatchObject({
                _tag: "Some",
                value: { reset: true, roots: { echo: { kind: "value", value: "a" } } },
            });
            expect([opened, closed]).toEqual([1, 1]);
            expect(
                (yield* Effect.flip(Stream.runHead(liveQuery(owner, ir, inputDoc, { inputs: { key: 1 } }))))
                    .kind
            ).toBe("InvalidRequest");
            const leaf = { ...inputDoc, select: inputDoc.select.slice(0, 1) };
            expect(yield* Stream.runHead(liveQuery(owner, ir, leaf, request))).toMatchObject({
                _tag: "Some",
                value: { reset: true, roots: { matches: expect.anything() } },
            });
            expect(selected).toBe(1);
            yield* ownedFixture({ namespace, tables, module: contentAndPins });
            expect((yield* Effect.flip(Stream.runHead(stream))).kind).toBe("SchemaMismatch");
            expect([opened, closed]).toEqual([1, 1]);
        })
);

const events = {
    ...ir,
    objectTypes: [
        {
            ...ir.objectTypes[0]!,
            properties: [
                ...ir.objectTypes[0]!.properties,
                { name: "at", displayName: "At", type: Type.timestamp({}) },
            ],
        },
    ],
    actionTypes: [{ name: "ingest", displayName: "Ingest", parameters: [] }],
};
const event = (id: string, time = -101) => ({
    id,
    body: id,
    at: Temporal.Instant.fromEpochMilliseconds(time),
});
const rowRetention = { Note: { by: "at", retainMs: 100 } };
const all = objectSubset("Note");
for (const fast of [true, false])
    it.effect(
        `bulk actions and bounded retention publish exactly the final rows and deleted keys (native ${fast})`,
        () =>
            Effect.gen(function* () {
                const tables = yield* Memory.make();
                const inserted = [
                    ...Array.from({ length: 102 }, (_, i) => event(String(i))),
                    event("boundary", -100),
                    event("fresh", 0),
                ];
                let appended = 0,
                    expired = 0;
                const backend = yield* ownedFixture({
                    tables,
                    namespace,
                    ir: events,
                    rowRetention,
                    store: {
                        append: ({ tx, table, objectType }, rows) => {
                            expect(objectType).toBe("Note");
                            if (!fast) return;
                            return Effect.gen(function* () {
                                expect(yield* transactionMode(tables)).toBe("readwrite");
                                appended++;
                                yield* tx.putMany(table, rows);
                            });
                        },
                        expire: ({ tx, table, objectType }, { query, limit, before }) => {
                            if (!fast) return;
                            return Effect.gen(function* () {
                                expired++;
                                expect(objectType).toBe("Note");
                                expect(before.epochMilliseconds).toBe(-100);
                                expect(limit).toBe(100);
                                const victims = yield* tx.query(table, query);
                                for (const { key } of victims) yield* tx.delete(table, key);
                                return victims.map((row) => row.key);
                            });
                        },
                    },
                    mutators: {
                        ingest: (tx) =>
                            Effect.gen(function* () {
                                yield* tx.append("Note", inserted);
                                yield* tx.patch("Note", "fresh", [{ path: ["body"], value: "final" }]);
                                yield* tx.delete("Note", "0");
                            }),
                    },
                });
                const command = { id: "batch", name: "ingest", parameters: {} };
                const receipt = yield* backend.applyAction(command);
                expect(yield* backend.applyAction(command)).toEqual(receipt);
                expect(receipt.affected?.[0]?.keys).toHaveLength(104);
                expect(appended).toBe(fast ? 1 : 0);
                const first = yield* backend.changes!.pull({});
                expect(first.commits).toHaveLength(1);
                expect(first.commits[0]?.changes).toHaveLength(104);
                expect(first.commits[0]?.changes[0]).toEqual({
                    kind: "delete",
                    objectType: "Note",
                    key: "0",
                });
                expect(first.commits[0]?.changes.at(-1)).toEqual({
                    kind: "put",
                    objectType: "Note",
                    key: "fresh",
                    value: { ...event("fresh", 0), body: "final" },
                });
                yield* backend.collectGarbage();
                expect((yield* readObjects(backend, all)).rows).toHaveLength(3);
                yield* backend.collectGarbage();
                yield* backend.collectGarbage();
                expect(expired).toBe(fast ? 3 : 0);
                expect((yield* readObjects(backend, all)).rows.map((row) => row.key)).toEqual([
                    "boundary",
                    "fresh",
                ]);
                const removed = yield* backend.changes!.pull({ cursor: receipt.cursor });
                expect(removed.commits.map((commit) => commit.changes.length)).toEqual([100, 1]);
                const changes = removed.commits.flatMap((commit) => commit.changes);
                expect(changes.every((change) => change.kind === "delete")).toBe(true);
                expect(new Set(changes.map((change) => change.key))).toEqual(
                    new Set(inserted.slice(1, 102).map((row) => row.id))
                );
            })
    );

it.effect(
    "invalid append, duplicate identity or an incomplete native batch rolls back earlier writes even when the error is caught",
    () =>
        Effect.gen(function* () {
            const backend = yield* ownedFixture({
                namespace,
                tables: yield* Memory.make(),
                ir,
                store: {
                    append: ({ tx, table }, rows) =>
                        rows.length === 2 ? tx.putMany(table, rows.slice(0, 1)) : undefined,
                },
            });
            yield* backend.storage.transaction((tx) => tx.append("Note", [row]));
            const before = yield* readObjects(backend, all);
            for (const [values, kind] of [
                [[row], "Conflict"],
                [
                    [
                        { ...row, id: "b" },
                        { ...row, id: "b" },
                    ],
                    "Conflict",
                ],
                [
                    [
                        { ...row, id: "b" },
                        { ...row, id: "c" },
                    ],
                    "InvalidConfiguration",
                ],
                // Like put, an invalid value produced by a trusted writer is a
                // codec failure. Input validation belongs at the action boundary.
                [[{ id: "b", body: 1 }], "Internal"],
            ] as const) {
                const failure = yield* Effect.flip(
                    backend.storage.transaction((tx) =>
                        Effect.gen(function* () {
                            yield* tx.put("Note", { ...row, id: "rollback" });
                            yield* tx.append("Note", values).pipe(Effect.ignore);
                        })
                    )
                );
                expect(failure.kind).toBe(kind);
                expect(yield* readObjects(backend, all)).toEqual(before);
            }
        })
);

it.effect("a failed expiration cannot lose an object, leave a phantom delete or silently use the sweep", () =>
    Effect.gen(function* () {
        const tables = yield* Memory.make();
        const owner = yield* ownedFixture({
            tables,
            namespace,
            ir: events,
            rowRetention,
            store: {
                expire: ({ tx, table }) =>
                    Effect.gen(function* () {
                        yield* tx.delete(table, "a");
                        return ["a", "a"];
                    }),
            },
        });
        yield* owner.storage.transaction((tx) => tx.append("Note", [event("a")]));
        const before = yield* readObjects(owner, all);
        expect((yield* Effect.flip(owner.collectGarbage())).kind).toBe("InvalidConfiguration");
        expect(yield* readObjects(owner, all)).toEqual(before);
        expect((yield* owner.changes!.pull({ cursor: before.cursor })).commits).toEqual([]);
    })
);

it.effect("retention must name a timestamp and a positive duration before a module activates", () =>
    Effect.gen(function* () {
        for (const policy of [
            { by: "id", retainMs: 100 },
            { by: "at", retainMs: 0 },
            { by: "at", retainMs: Infinity },
        ]) {
            const failure = yield* Effect.flip(
                ownedFixture({
                    namespace,
                    tables: yield* Memory.make(),
                    module: { revision: "v1", ontology: events },
                    rowRetention: { Note: policy },
                })
            );
            expect(failure.kind).toBe("InvalidConfiguration");
        }
    })
);
