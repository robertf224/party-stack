import { o, type OntologyIR } from "@party-stack/ontology-spec";
import { OntologyStorageError, SchemaMismatch } from "@party-stack/ontology-storage";
import { byteSource } from "@party-stack/ontology-storage/blobs";
import { collectByteBlob } from "@party-stack/ontology-storage/blobs";
import { makeBlobStorage } from "@party-stack/ontology-storage/blobs";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Table } from "@party-stack/ontology-storage/tables";
import { Clock, Effect, Result, Deferred, Fiber, Scope, Exit, Stream } from "effect";
import { Temporal } from "temporal-polyfill";
import { expect, test } from "vitest";
import { makeOwnedBackend, type OwnedTransaction } from "./owned.js";
import { objectSubset } from "./subset.js";
import { BackendError, type ActionReceipt } from "./index.js";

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
            { name: "id", displayName: "Id", type: o.string({}) },
            { name: "count", displayName: "Count", type: o.integer({}) },
        ],
    })),
    actionTypes: ["increment", "fail"].map((name) => ({
        name,
        displayName: name,
        logic: [],
        parameters: [
            { name: "id", displayName: "Id", type: o.string({}) },
            { name: "amount", displayName: "Amount", type: o.integer({}) },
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

test("closing an owned backend releases watches opened by independent request scopes", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const owner = yield* Scope.make();
                const backend = yield* Scope.provide(
                    makeOwnedBackend({
                        namespace: "watch-owner",
                        ir,
                        tables: yield* Memory.make(),
                        mutators: {},
                        maintenance: false,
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

const receiptTable = (namespace: string) =>
    Table.make<{ fingerprint: string; receipt: ActionReceipt; completedAt: number }>({
        name: JSON.stringify(["backend", namespace, "receipts"]),
    });

test("legacy JSON receipts replay at preflight and inside the write transaction", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const tables = yield* Memory.make();
                const namespace = "legacy-receipts";
                const receipts = receiptTable(namespace);
                const invocation = { id: "old", name: "increment", parameters: { id: "counter", amount: 1 } };
                const receipt = {
                    operationId: invocation.id,
                    outcome: "committed",
                    cursor: "previous",
                } as const;
                yield* tables.put(receipts, '["system","old"]', {
                    fingerprint: '["increment",{"amount":1,"id":"counter"},[],null]',
                    receipt,
                    completedAt: yield* Clock.currentTimeMillis,
                });
                for (const race of [false, true]) {
                    const backend = yield* makeOwnedBackend({
                        namespace,
                        ir,
                        tables: {
                            ...tables,
                            // A concurrent commit can become visible only after the preflight.
                            get: (table, key, options) =>
                                race && table.name === receipts.name && !options?.forUpdate
                                    ? Effect.succeed(undefined)
                                    : tables.get(table, key, options),
                        },
                        mutators: { increment: () => Effect.die("replayed a committed action") },
                    });
                    expect(yield* backend.applyAction(invocation)).toEqual(receipt);
                    const changed = { ...invocation, parameters: { ...invocation.parameters, amount: 2 } };
                    expect((yield* Effect.flip(backend.applyAction(changed))).kind).toBe("Conflict");
                }
            })
        )
    );
});

test("new receipts use the portable codec for ordinary and typed parameters", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                let calls = 0;
                const options = {
                    namespace: "portable-receipts",
                    ir: {
                        ...ir,
                        actionTypes: [
                            {
                                name: "save",
                                displayName: "Save",
                                logic: [],
                                parameters: [
                                    { name: "name", displayName: "Name", type: o.string({}) },
                                    { name: "value", displayName: "Value", type: o.unknown({}) },
                                ],
                            },
                        ],
                    },
                    tables: yield* Memory.make(),
                    mutators: {
                        save: () =>
                            Effect.sync(() => {
                                calls++;
                            }),
                    },
                };
                const backend = yield* makeOwnedBackend(options);
                const request = (id: string, value: unknown) => ({
                    id,
                    name: "save",
                    parameters: { name: "task", value },
                });
                const json = request("one", { a: null });
                const previous = yield* backend.applyAction(json);
                const receipts = receiptTable(options.namespace);
                const codec = Table.make<unknown>({ name: "test-value" });
                const stored = yield* options.tables.get(receipts, '["system","one"]');
                expect(stored?.fingerprint).toBe(codec.encode([json.name, json.parameters, [], undefined]));
                expect(yield* backend.applyAction(json)).toEqual(previous);
                const day = Temporal.PlainDate.from("2026-01-02");
                const native = request("two", { a: undefined, day });
                // Pin receipts previously used a JSON array with just the parameters encoded.
                const legacy = { ...native, id: "pin" };
                const receipt = { operationId: legacy.id, outcome: "committed" } as const;
                yield* options.tables.put(receipts, '["system","pin"]', {
                    fingerprint: JSON.stringify([legacy.name, codec.encode(legacy.parameters), [], null]),
                    receipt,
                    completedAt: yield* Clock.currentTimeMillis,
                });
                expect(yield* backend.applyAction(legacy)).toEqual(receipt);
                expect((yield* Effect.flip(backend.applyAction(request("pin", { day })))).kind).toBe(
                    "Conflict"
                );
                const saved = yield* backend.applyAction(native);
                expect(yield* backend.applyAction(request("two", { day, a: undefined }))).toEqual(saved);
                for (const other of [{ day }, { day, a: null }, { a: undefined, day: day.toString() }])
                    expect((yield* Effect.flip(backend.applyAction(request("two", other)))).kind).toBe(
                        "Conflict"
                    );
                const invalid = { ...native, id: "three", parameters: { ...native.parameters, name: 123 } };
                expect((yield* Effect.flip(backend.applyAction(invalid))).kind).toBe("ValidationFailed");
                const unsupported = request("four", Temporal.Duration.from("P1D"));
                expect((yield* Effect.flip(backend.applyAction(unsupported))).kind).toBe("ValidationFailed");
                expect(calls).toBe(2);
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
            const backend = yield* makeOwnedBackend(options);
            const invocation = { id: "one", name: "increment", parameters: { id: "counter", amount: 1 } };
            const receipt = yield* backend.applyAction(invocation);
            expect(receipt.outcome).toBe("committed");
            expect(
                yield* backend.applyAction({ ...invocation, parameters: { amount: 1, id: "counter" } })
            ).toEqual(receipt);
            const reopened = yield* makeOwnedBackend(options);
            expect(yield* reopened.applyAction(invocation)).toEqual(receipt);
            expect(Result.isFailure(yield* Effect.result(escaped!.get("Counter", "counter")))).toBe(true);
            const conflict = yield* Effect.result(
                backend.applyAction({ ...invocation, parameters: { id: "counter", amount: 2 } })
            );
            expect(Result.isFailure(conflict) && conflict.failure.kind).toBe("Conflict");
            const snapshot = yield* backend.loadSubset(objectSubset("Counter"));
            expect(snapshot.rows).toEqual([{ key: "counter", value: { id: "counter", count: 1 } }]);
            expect(snapshot.cursor).toBe(receipt.cursor);
            const failed = yield* Effect.result(
                backend.applyAction({ id: "failed", name: "fail", parameters: { id: "ignored", amount: 1 } })
            );
            expect(Result.isFailure(failed)).toBe(true);
            expect((yield* backend.loadSubset(objectSubset("Other"))).rows).toEqual([]);
            expect((yield* backend.loadSubset(objectSubset("Counter"))).rows).toEqual(snapshot.rows);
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
            const backend = yield* makeOwnedBackend({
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
            expect((yield* backend.loadSubset(objectSubset("Counter"))).rows[0]?.value.count).toBe(12);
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
                                { name: "id", displayName: "ID", type: o.string({}) },
                                { name: "photo", displayName: "Photo", type: o.attachment({}) },
                            ],
                        },
                    ],
                    actionTypes: [
                        {
                            name: "create",
                            displayName: "Create",
                            logic: [],
                            parameters: [
                                { name: "id", displayName: "ID", type: o.string({}) },
                                { name: "photo", displayName: "Photo", type: o.attachment({}) },
                            ],
                        },
                    ],
                };
                const uploaded = yield* Deferred.make<void>();
                const finish = yield* Deferred.make<void>();
                const backend = yield* makeOwnedBackend({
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
                expect((yield* backend.loadSubset(objectSubset("Asset"))).rows).toEqual([]);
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
            const backend = yield* makeOwnedBackend({
                namespace: "trusted-integration",
                ir,
                tables,
                mutators: {},
            });
            const before = yield* backend.loadSubset(objectSubset("Counter"));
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
            const backend = yield* makeOwnedBackend({
                namespace: "journal-failure",
                ir,
                tables,
                mutators: {},
            });
            const before = yield* backend.loadSubset(objectSubset("Counter"));
            rejectJournal = true;
            const exit = yield* Effect.exit(
                backend.storage.transaction((tx) => tx.put("Counter", { id: "one", count: 1 }))
            );
            expect(exit._tag).toBe("Failure");
            rejectJournal = false;
            expect(yield* backend.storage.read((tx) => tx.get("Counter", "one"))).toBeUndefined();
            expect((yield* backend.changes!.pull({ cursor: before.cursor })).commits).toEqual([]);
            expect((yield* backend.loadSubset(objectSubset("Counter"))).cursor).toBe(before.cursor);
            yield* backend.storage.transaction((tx) => tx.put("Counter", { id: "one", count: 1 }));
            expect((yield* backend.changes!.pull({ cursor: before.cursor })).commits).toHaveLength(1);
        }).pipe(Effect.scoped)
    );
});

test("unknown names are invalid requests, while declared capabilities without handlers are not implemented", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const backend = yield* makeOwnedBackend({
                namespace: "owned-names",
                tables: yield* Memory.make(),
                ir: {
                    ...ir,
                    functions: [
                        {
                            name: "declared",
                            displayName: "Declared",
                            parameters: [],
                            returnType: o.string({}),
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
                            logic: [],
                            returnType: o.timestamp({}),
                        },
                        {
                            name: "invalidResult",
                            displayName: "Invalid result",
                            parameters: [],
                            logic: [],
                            returnType: o.integer({}),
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
                const first = yield* Scope.provide(makeOwnedBackend(options), scope);
                const receipt = yield* first.applyAction(request);
                expect(receipt.result).toBe("2026-11-03T12:00:00Z");
                expect((yield* first.changes!.pull({})).commits[0]).not.toHaveProperty("result");
                yield* Scope.close(scope, Exit.void);
                const reopened = yield* makeOwnedBackend(options);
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
                    (yield* reopened.loadSubset(objectSubset("Counter"))).rows.map((row) => row.key)
                ).toEqual(["one"]);
            })
        )
    );
});

test("acquired owned watches buffer commits before stream consumption", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const backend = yield* makeOwnedBackend({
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
                    maintenance: false,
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
                expect((yield* backend.loadSubset(objectSubset("Counter"))).rows[0]?.value.count).toBe(4);
            })
        )
    );
});
