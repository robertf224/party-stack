import {
    schema as s,
    compose,
    implementOntology,
    owned,
    Type,
    type OntologyIR,
} from "@party-stack/ontology-spec";
import { lte, metadata } from "@party-stack/ontology-spec/expression";
import * as q from "@party-stack/ontology-spec/query/ir";
import { OntologyStorageError, SchemaMismatch } from "@party-stack/ontology-storage";
import { byteSource } from "@party-stack/ontology-storage/blobs";
import { collectByteBlob } from "@party-stack/ontology-storage/blobs";
import { makeBlobStorage } from "@party-stack/ontology-storage/blobs";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { build } from "@party-stack/ontology-storage/module";
import { Effect, Result, Deferred, Fiber, Scope, Exit, Stream } from "effect";
import { Temporal } from "temporal-polyfill";
import { expect, test } from "vitest";
import { queryData, readObjects, objectDocument } from "./query.js";
import { objectSubset } from "./subset.js";
import { ownedFixture } from "./testing.js";
import { BackendError } from "./index.js";
import type { OwnedTransaction } from "./owned.js";

const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    functions: [],
    objectTypes: ["Counter", "Other"].map((name) => ({
        name,
        displayName: name,
        pluralDisplayName: name,
        primaryKey: "id",
        properties: [
            { name: "id", displayName: "Id", type: Type.string({}) },
            { name: "count", displayName: "Count", type: Type.integer({}) },
        ],
    })),
    actionTypes: ["increment", "fail"].map((name) => ({
        name,
        displayName: name,

        parameters: [
            { name: "id", displayName: "Id", type: Type.string({}) },
            { name: "amount", displayName: "Amount", type: Type.integer({}) },
        ],
    })),
};
const rejected = () =>
    new BackendError({
        operation: "applyAction",
        kind: "ValidationFailed",
        message: "Expected rejection",
        retryable: false,
    });

test("a nested input cannot lose unknown fields before subscription authorization", async () => {
    const ir = s.ontology({
        id: "registry",
        objectTypes: {},
        actionTypes: { register: s.actionType({ parameters: { definition: s.subscriptionDefinition() } }) },
    });
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                let invoked = false;
                const backend = yield* ownedFixture({
                    namespace: "validation",
                    ir,
                    tables: yield* Memory.make(),
                    mutators: {
                        register: () =>
                            Effect.sync(() => {
                                invoked = true;
                            }),
                    },
                });
                const parameters = {
                    definition: {
                        kind: "onSchedule",
                        actionType: "run",
                        intervalMs: 100,
                        parameters: {},
                        user: "other",
                    },
                };
                expect(
                    yield* Effect.result(backend.applyAction({ name: "register", id: "a", parameters }))
                ).toMatchObject({ _tag: "Failure", failure: { kind: "ValidationFailed" } });
                expect(invoked).toBe(false);
                expect(yield* backend.validateAction!("register", parameters)).toMatchObject({
                    certain: true,
                    value: { kind: "err" },
                });
            })
        )
    );
});

test("closing an owned backend releases watches opened by independent request scopes", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const owner = yield* Scope.make();
                const backend = yield* Scope.provide(
                    ownedFixture({
                        namespace: "watch-owner",
                        ir,
                        tables: yield* Memory.make(),
                        mutators: {},
                    }),
                    owner
                );
                const watch = yield* backend.changes!.watch!;
                const watching = yield* Stream.runDrain(watch).pipe(
                    Effect.forkScoped({ startImmediately: true })
                );
                yield* Scope.close(owner, Exit.void);
                yield* Fiber.await(watching).pipe(Effect.timeout("1 second"));
            })
        )
    );
});

test("owned commits atomically persist rows, receipts, and ordered source-scoped change batches", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            let escaped: OwnedTransaction | undefined;
            const options = {
                namespace: "owned-test",
                ir,
                tables,
                mutators: {
                    increment: (tx: OwnedTransaction, action: { parameters: Record<string, unknown> }) =>
                        Effect.gen(function* () {
                            escaped = tx;
                            const id = action.parameters.id as string;
                            const previous = yield* tx.get("Counter", id);
                            yield* tx.put("Counter", {
                                id,
                                count: Number(previous?.count ?? 0) + Number(action.parameters.amount),
                            });
                            const ownWrite = yield* tx.get("Counter", id);
                            expect(ownWrite?.count).toBe(
                                Number(previous?.count ?? 0) + Number(action.parameters.amount)
                            );
                        }),
                    fail: (tx: OwnedTransaction) =>
                        Effect.gen(function* () {
                            yield* tx.put("Counter", { id: "rollback", count: 99 });
                            yield* tx.put("Other", { id: "rollback", count: 99 });
                            return yield* rejected();
                        }),
                },
            };
            const backend = yield* ownedFixture(options);
            const invocation = { id: "one", name: "increment", parameters: { id: "counter", amount: 1 } };
            const receipt = yield* backend.applyAction(invocation);
            expect(receipt.outcome).toBe("committed");
            expect(
                yield* backend.applyAction({ ...invocation, parameters: { amount: 1, id: "counter" } })
            ).toEqual(receipt);
            const reopened = yield* ownedFixture(options);
            expect(yield* reopened.applyAction(invocation)).toEqual(receipt);
            expect(Result.isFailure(yield* Effect.result(escaped!.get("Counter", "counter")))).toBe(true);
            const conflict = yield* Effect.result(
                backend.applyAction({ ...invocation, parameters: { id: "counter", amount: 2 } })
            );
            expect(Result.isFailure(conflict) && conflict.failure.kind).toBe("Conflict");
            const snapshot = yield* readObjects(backend, objectSubset("Counter"));
            expect(snapshot.rows).toEqual([{ key: "counter", value: { id: "counter", count: 1 } }]);
            expect(snapshot.cursor).toBe(receipt.cursor);
            const failed = yield* Effect.result(
                backend.applyAction({ id: "failed", name: "fail", parameters: { id: "ignored", amount: 1 } })
            );
            expect(Result.isFailure(failed)).toBe(true);
            expect((yield* readObjects(backend, objectSubset("Other"))).rows).toEqual([]);
            expect((yield* readObjects(backend, objectSubset("Counter"))).rows).toEqual(snapshot.rows);
            const all = yield* backend.changes!.pull({});
            expect(all.commits).toEqual([
                {
                    cursor: receipt.cursor,
                    operationId: "one",
                    changes: [
                        {
                            kind: "put",
                            objectType: "Counter",
                            key: "counter",
                            value: { id: "counter", count: 1 },
                        },
                    ],
                },
            ]);
            expect((yield* backend.changes!.pull({ cursor: snapshot.cursor })).commits).toEqual([]);
            const invalid = yield* Effect.result(
                backend.changes!.pull({ cursor: JSON.stringify({ source: "other", revision: 1 }) })
            );
            expect(Result.isFailure(invalid) && invalid.failure.kind).toBe("SourceMismatch");
        }).pipe(Effect.scoped)
    );
});

test("concurrent actions read their transaction state and journal pagination never skips commits", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const backend = yield* ownedFixture({
                namespace: "concurrent",
                ir,
                tables,
                mutators: {
                    increment: (tx, action) =>
                        Effect.gen(function* () {
                            const previous = yield* tx.get("Counter", action.parameters.id as string);
                            yield* Effect.yieldNow;
                            yield* tx.put("Counter", {
                                id: action.parameters.id,
                                count: Number(previous?.count ?? 0) + 1,
                            });
                        }),
                },
            });
            yield* Effect.all(
                Array.from({ length: 12 }, (_, index) =>
                    backend.applyAction({
                        id: `invocation-${index}`,
                        name: "increment",
                        parameters: { id: "shared", amount: 1 },
                    })
                ),
                { concurrency: "unbounded" }
            );
            expect((yield* readObjects(backend, objectSubset("Counter"))).rows[0]?.value.count).toBe(12);
            let cursor: string | undefined;
            const ids: string[] = [];
            do {
                const page = yield* backend.changes!.pull({ cursor, limit: 3 });
                ids.push(...page.commits.map((commit) => commit.operationId!));
                cursor = page.cursor;
                if (!page.hasMore) break;
            } while (true);
            expect(new Set(ids).size).toBe(12);
            expect(ids).toHaveLength(12);
        }).pipe(Effect.scoped)
    );
});

test("attachment checks and query projections share authoritative metadata, including dimensions", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const file = s.attachment({
                    checks: [{ test: (v) => lte(metadata(v).dimensions.width, 2), message: "Too wide." }],
                });
                const definition = s.ontology({
                    objectTypes: {
                        Asset: s.objectType({ primaryKey: "id", properties: { id: s.string(), file } }),
                    },
                    actionTypes: { upload: s.actionType({ parameters: { id: s.string(), file } }) },
                });
                const backend = yield* ownedFixture({
                    namespace: "metadata",
                    tables: yield* Memory.make(),
                    ir: definition,
                    mutators: { upload: (tx, invocation) => tx.put("Asset", invocation.parameters) },
                });
                const upload = (id: string, width: number) =>
                    backend.applyAction({
                        id,
                        name: "upload",
                        parameters: { id, file: { id, type: "image/gif" } },
                        attachmentUploads: [
                            {
                                attachment: { id },
                                target: {},
                                blob: new Blob(
                                    [new Uint8Array([71, 73, 70, 56, 57, 97, width, 0, 1, 0, 0, 0, 0, 59])],
                                    { type: "image/gif" }
                                ),
                            },
                        ],
                    });
                expect(yield* Effect.result(upload("bad", 9))).toMatchObject({
                    _tag: "Failure",
                    failure: { message: "Too wide." },
                });
                yield* upload("ok", 2);
                const expression = q.field("a", "file");
                const query = {
                    select: [
                        q.sub("assets", {
                            from: { source: { objectType: "Asset" }, binding: "a" },
                            select: [
                                q.selectField("width", q.metadata(expression, "width")),
                                q.selectField("size", q.metadata(expression, "size")),
                            ],
                        }),
                    ],
                };
                expect(yield* queryData(backend, query)).toEqual({ assets: [{ width: 2, size: 14 }] });
            })
        )
    );
});

test("owned action transactions reject uploads collected before commit and retain uploads committed first", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const tables = yield* Memory.make();
                const values = new Map<string, Blob>();
                const blobs = yield* makeBlobStorage({
                    namespace: "owned-uploads",
                    tables,
                    attachmentBytesRetentionMode: "authoritative",
                    bytes: {
                        read: (key) =>
                            Effect.sync(() => {
                                const value = values.get(key);
                                return value === undefined ? undefined : byteSource(value);
                            }),
                        write: (key, value) =>
                            collectByteBlob(value).pipe(
                                Effect.map((blob) => {
                                    values.set(key, blob);
                                })
                            ),
                        delete: (key) =>
                            Effect.sync(() => {
                                values.delete(key);
                            }),
                    },
                });
                const definition: OntologyIR = {
                    ...ir,
                    objectTypes: [
                        {
                            name: "Asset",
                            displayName: "Asset",
                            pluralDisplayName: "Assets",
                            primaryKey: "id",
                            properties: [
                                { name: "id", displayName: "ID", type: Type.string({}) },
                                { name: "photo", displayName: "Photo", type: Type.attachment({}) },
                            ],
                        },
                    ],
                    actionTypes: [
                        {
                            name: "create",
                            displayName: "Create",

                            parameters: [
                                { name: "id", displayName: "ID", type: Type.string({}) },
                                { name: "photo", displayName: "Photo", type: Type.attachment({}) },
                            ],
                        },
                    ],
                };
                const uploaded = yield* Deferred.make<void>();
                const finish = yield* Deferred.make<void>();
                const backend = yield* ownedFixture({
                    namespace: "owned-uploads",
                    ir: definition,
                    tables,
                    blobs,
                    prepareUploads: () =>
                        Effect.gen(function* () {
                            yield* blobs.stage("photo", new Blob(["keep"]));
                            yield* Deferred.succeed(uploaded, undefined);
                            yield* Deferred.await(finish);
                            return Effect.void;
                        }).pipe(Effect.mapError(() => rejected())),
                    mutators: { create: (tx, invocation) => tx.put("Asset", invocation.parameters) },
                });
                const action = yield* Effect.forkScoped(
                    Effect.result(
                        backend.applyAction({
                            id: "action",
                            name: "create",
                            parameters: {
                                id: "asset",
                                photo: { id: "photo" },
                            },
                            attachmentUploads: [
                                { attachment: { id: "photo" }, blob: new Blob(["keep"]), target: {} },
                            ],
                        })
                    )
                );
                yield* Deferred.await(uploaded);
                // Upload preparation is outside the action transaction. An expired orphan
                // may legitimately disappear before the action establishes its references.
                expect(yield* blobs.collectGarbage({ olderThanMs: 0, orphanGraceMs: 0 })).toBe(1);
                yield* Deferred.succeed(finish, undefined);
                const collectedFirst = yield* Fiber.join(action);
                expect(Result.isFailure(collectedFirst)).toBe(true);
                expect((yield* readObjects(backend, objectSubset("Asset"))).rows).toEqual([]);
                expect(yield* blobs.metadata("photo")).toBeUndefined();
                // No successful receipt was recorded: the same invocation can upload again.
                const committedFirst = yield* backend.applyAction({
                    id: "action",
                    name: "create",
                    parameters: { id: "asset", photo: { id: "photo" } },
                    attachmentUploads: [
                        { attachment: { id: "photo" }, blob: new Blob(["keep"]), target: {} },
                    ],
                });
                expect(committedFirst.outcome).toBe("committed");
                expect(yield* blobs.collectGarbage({ olderThanMs: 0, orphanGraceMs: 0 })).toBe(0);
                expect(values.size).toBe(1);
                expect((yield* blobs.read("photo"))?.size).toBe(4);
            })
        )
    );
});

test("trusted integrations share the action journal and preserve callback errors on rollback", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const backend = yield* ownedFixture({
                namespace: "trusted-integration",
                ir,
                tables,
                mutators: {},
            });
            const before = yield* readObjects(backend, objectSubset("Counter"));
            const value = yield* backend.storage.transaction((tx) =>
                Effect.gen(function* () {
                    yield* tx.put("Counter", { id: "one", count: 1 });
                    yield* tx.put("Counter", { id: "one", count: 2 });
                    yield* tx.put("Other", { id: "two", count: 3 });
                    return "return value";
                })
            );
            expect(value).toBe("return value");
            const page = yield* backend.changes!.pull({ cursor: before.cursor });
            expect(page.commits).toHaveLength(1);
            expect(page.commits[0]?.operationId).toBeUndefined();
            expect(page.commits[0]?.changes).toEqual([
                { kind: "put", objectType: "Counter", key: "one", value: { id: "one", count: 2 } },
                { kind: "put", objectType: "Other", key: "two", value: { id: "two", count: 3 } },
            ]);
            const marker = new Error("callback rejected");
            const failed = yield* Effect.result(
                backend.storage.transaction((tx) =>
                    Effect.gen(function* () {
                        yield* tx.delete("Counter", "one");
                        return yield* Effect.fail(marker);
                    })
                )
            );
            expect(Result.isFailure(failed) && failed.failure).toBe(marker);
            const mismatch = new OntologyStorageError({
                operation: "read",
                reason: new SchemaMismatch({
                    message: "Definition changed.",
                    table: "Counter",
                    expected: 1,
                    actual: 2,
                }),
            });
            for (const operation of [backend.storage.read, backend.storage.transaction]) {
                const result = yield* Effect.result(operation(() => Effect.fail(mismatch)));
                expect(result).toMatchObject({
                    _tag: "Failure",
                    failure: { kind: "SchemaMismatch", retryable: false },
                });
            }
            expect(yield* backend.storage.read((tx) => tx.get("Counter", "one"))).toEqual({
                id: "one",
                count: 2,
            });
            yield* backend.storage.transaction((tx) =>
                tx.ensureIndex("Counter", { name: "count", field: { _tag: "Field", path: ["count"] } })
            );
            expect((yield* backend.changes!.pull({ cursor: page.cursor })).commits).toEqual([]);
        }).pipe(Effect.scoped)
    );
});

test("a failed journal append rolls back the integration's object writes", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const raw = yield* Memory.make();
            let rejectJournal = false;
            const tables = {
                ...raw,
                insert: ((table, key, value) =>
                    rejectJournal && table.name === JSON.stringify(["backend", "journal-failure", "journal"])
                        ? Effect.die(new Error("journal unavailable"))
                        : raw.insert(table, key, value)) as typeof raw.insert,
            };
            const backend = yield* ownedFixture({
                namespace: "journal-failure",
                ir,
                tables,
                mutators: {},
            });
            const before = yield* readObjects(backend, objectSubset("Counter"));
            rejectJournal = true;
            const exit = yield* Effect.exit(
                backend.storage.transaction((tx) => tx.put("Counter", { id: "one", count: 1 }))
            );
            expect(exit._tag).toBe("Failure");
            rejectJournal = false;
            expect(yield* backend.storage.read((tx) => tx.get("Counter", "one"))).toBeUndefined();
            expect((yield* backend.changes!.pull({ cursor: before.cursor })).commits).toEqual([]);
            expect((yield* readObjects(backend, objectSubset("Counter"))).cursor).toBe(before.cursor);
            yield* backend.storage.transaction((tx) => tx.put("Counter", { id: "one", count: 1 }));
            expect((yield* backend.changes!.pull({ cursor: before.cursor })).commits).toHaveLength(1);
        }).pipe(Effect.scoped)
    );
});

test("unknown names are invalid requests, while declared capabilities without handlers are not implemented", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const backend = yield* ownedFixture({
                namespace: "owned-names",
                tables: yield* Memory.make(),
                ir: {
                    ...ir,
                    functions: [
                        {
                            name: "declared",
                            displayName: "Declared",
                            parameters: [],
                            returnType: Type.string({}),
                        },
                    ],
                },
                mutators: {},
            });
            const results = yield* Effect.all(
                [
                    backend.applyAction({ id: "bad", name: "unknown", parameters: {} }),
                    backend.applyAction({
                        id: "known",
                        name: "increment",
                        parameters: { id: "one", amount: 1 },
                    }),
                    backend.validateAction!("unknown", {}),
                    backend.executeFunction("unknown", {}),
                    backend.executeFunction("declared", {}),
                ].map(Effect.result)
            );
            expect(
                results.map((result) => (result._tag === "Failure" ? result.failure.kind : "success"))
            ).toEqual([
                "InvalidRequest",
                "NotImplemented",
                "InvalidRequest",
                "InvalidRequest",
                "NotImplemented",
            ]);
            expect((yield* backend.changes!.pull({})).commits).toEqual([]);
        }).pipe(Effect.scoped)
    );
});

test("action results commit with edits and survive receipt recovery without reexecution", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const tables = yield* Memory.make();
                let executions = 0;
                const definition: OntologyIR = {
                    ...ir,
                    actionTypes: [
                        {
                            name: "result",
                            displayName: "Result",
                            parameters: [],

                            returnType: Type.timestamp({}),
                        },
                        {
                            name: "invalidResult",
                            displayName: "Invalid result",
                            parameters: [],

                            returnType: Type.integer({}),
                        },
                    ],
                };
                const options = {
                    namespace: "action-results",
                    tables,
                    ir: definition,
                    mutators: {
                        result: (tx: OwnedTransaction) =>
                            Effect.gen(function* () {
                                executions++;
                                yield* tx.put("Counter", { id: "one", count: 1 });
                                return Temporal.Instant.from("2026-11-03T12:00:00Z");
                            }),
                        invalidResult: (tx: OwnedTransaction) =>
                            tx.put("Counter", { id: "bad", count: 9 }).pipe(Effect.as("wrong type")),
                    },
                };
                const request = { id: "result-1", name: "result", parameters: {} };
                const scope = yield* Scope.make();
                const first = yield* Scope.provide(ownedFixture(options), scope);
                const receipt = yield* first.applyAction(request);
                expect(receipt.result).toBe("2026-11-03T12:00:00Z");
                expect((yield* first.changes!.pull({})).commits[0]).not.toHaveProperty("result");
                yield* Scope.close(scope, Exit.void);
                const reopened = yield* ownedFixture(options);
                expect(yield* reopened.applyAction(request)).toEqual(receipt);
                expect(executions).toBe(1);
                const failed = yield* Effect.result(
                    reopened.applyAction({ id: "bad-1", name: "invalidResult", parameters: {} })
                );
                expect(failed).toMatchObject({
                    _tag: "Failure",
                    failure: { kind: "InvalidResponse", actionOutcome: "not-committed" },
                });
                expect(
                    (yield* readObjects(reopened, objectSubset("Counter"))).rows.map((row) => row.key)
                ).toEqual(["one"]);
            })
        )
    );
});

test("acquired owned watches buffer commits before stream consumption", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const backend = yield* ownedFixture({
                    namespace: "eager-watch",
                    ir,
                    tables: yield* Memory.make(),
                    mutators: {
                        increment: (tx, invocation) =>
                            tx.put("Counter", {
                                id: invocation.parameters.id,
                                count: invocation.parameters.amount,
                            }),
                    },
                });
                const scope = yield* Scope.fork(yield* Effect.scope);
                const watch = yield* Scope.provide(backend.changes!.watch!, scope);
                // No stream pull or consumer fiber exists yet. Registration must already
                // buffer this wake, and the sliding publisher must never await consumption.
                for (let i = 0; i < 3; i++)
                    yield* backend.applyAction({
                        id: `invocation-${i}`,
                        name: "increment",
                        parameters: { id: "one", amount: i },
                    });
                expect(yield* Stream.runHead(watch).pipe(Effect.timeout("1 second"))).toMatchObject({
                    _tag: "Some",
                    value: undefined,
                });
                yield* Scope.close(scope, Exit.void);
                yield* backend.applyAction({
                    id: "after-release",
                    name: "increment",
                    parameters: { id: "one", amount: 4 },
                });
                expect((yield* readObjects(backend, objectSubset("Counter"))).rows[0]?.value.count).toBe(4);
            })
        )
    );
});

test("a second ontology joins one write and never publishes partial state when an inner failure is caught", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const owner = yield* ownedFixture({ namespace: "parent", ir, tables, mutators: {} });
            const ledger = yield* ownedFixture({ namespace: "activity", ir, tables, mutators: {} });
            const get = (store: typeof ledger) => store.storage.read((tx) => tx.get("Counter", "one"));
            const persist = ledger.storage.inTransaction((tx) =>
                Effect.gen(function* () {
                    yield* tx.put("Counter", { id: "one", count: 2 });
                    yield* tx.put("Other", { id: "two", count: 3 });
                    return "committed";
                })
            );
            expect(yield* Effect.isFailure(persist)).toBe(true);
            expect(yield* tables.withReadTransaction(Effect.isFailure(persist))).toBe(true);
            const bad = owner.storage.transaction((tx) =>
                Effect.gen(function* () {
                    yield* tx.put("Counter", { id: "one", count: 1 });
                    const failed = ledger.storage.inTransaction((other) =>
                        other
                            .put("Counter", { id: "one", count: 9 })
                            .pipe(Effect.andThen(Effect.fail("interrupted")))
                    );
                    expect(yield* Effect.isFailure(failed)).toBe(true);
                })
            );
            expect(yield* Effect.isFailure(bad)).toBe(true);
            expect(yield* get(owner)).toBeUndefined();
            expect(yield* get(ledger)).toBeUndefined();
            expect((yield* ledger.changes!.pull({})).commits).toHaveLength(0);
            const result = yield* owner.storage.transaction((tx) =>
                tx.put("Counter", { id: "one", count: 1 }).pipe(Effect.andThen(persist))
            );
            expect(result).toBe("committed");
            expect(yield* get(owner)).toMatchObject({ count: 1 });
            expect(yield* get(ledger)).toMatchObject({ count: 2 });
            const changes = yield* ledger.changes!.pull({});
            expect(changes.commits).toHaveLength(1);
            expect(changes.commits[0]?.changes).toHaveLength(2);
        }).pipe(Effect.scoped)
    );
});

test("cold query indexes never hold backfill locks on two object types together", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const db = yield* Memory.make();
                let writers = 0;
                const tables: typeof db = {
                    ...db,
                    transaction: (body) =>
                        db.transaction((tx) => {
                            writers++;
                            return body(tx);
                        }),
                };
                const owner = yield* ownedFixture({ namespace: "plan", ir, tables, mutators: {} });
                const document = objectDocument(
                    ["Other", "Counter"].map((name) =>
                        objectSubset(name, { orderBy: [{ field: { _tag: "Field", path: ["count"] } }] })
                    )
                );
                const read = owner.storage.read(() => Effect.void, { ir, document });
                writers = 0;
                yield* read;
                expect(writers).toBe(2);
                yield* read;
                expect(writers).toBe(2);
            })
        )
    );
});

test("one owned composition commits edits to both components and the receipt as one batch", async () => {
    const counter = implementOntology({ ...ir, id: "counts", objectTypes: [ir.objectTypes[0]!] });
    const ledger = implementOntology({
        ...ir,
        id: "ledger",
        objectTypes: [ir.objectTypes[1]!],
        actionTypes: [],
    });
    const graph = build(owned(compose({ id: "meter", imports: { counter, ledger } })));
    expect(Object.keys(graph.nodes)).toHaveLength(1);
    const release = Object.values(graph.releases)[0]!;
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const tables = yield* Memory.make();
                let attempts = 0;
                const write = (tx: OwnedTransaction) =>
                    Effect.gen(function* () {
                        attempts++;
                        yield* tx.put("Counter", { id: "one", count: 4 });
                        yield* tx.put("Other", { id: "entry", count: 4 });
                    });
                const owner = yield* ownedFixture({
                    namespace: "meter",
                    module: release.manifest,
                    tables,
                    mutators: {
                        increment: write,
                        fail: (tx) => write(tx).pipe(Effect.andThen(Effect.fail(rejected()))),
                    },
                });
                const parameters = { id: "one", amount: 4 };
                expect(
                    yield* Effect.isFailure(owner.applyAction({ id: "first", name: "fail", parameters }))
                ).toBe(true);
                expect(yield* owner.storage.read((tx) => tx.get("Other", "entry"))).toBeUndefined();
                expect(yield* owner.storage.read((tx) => tx.get("Counter", "one"))).toBeUndefined();
                expect((yield* owner.changes!.pull({})).commits).toHaveLength(0);
                const call = { id: "next", name: "increment", parameters };
                const receipt = yield* owner.applyAction(call);
                expect(yield* owner.applyAction(call)).toEqual(receipt);
                expect(attempts).toBe(2);
                const { commits } = yield* owner.changes!.pull({});
                expect(commits).toHaveLength(1);
                expect(commits[0]!.changes.map((c) => c.objectType).sort()).toEqual(["Counter", "Other"]);
            })
        )
    );
});
