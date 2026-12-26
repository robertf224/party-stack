import { Type } from "@party-stack/ontology-spec";
import { compileEffectSchemas } from "@party-stack/ontology-spec/effect";
import { context } from "@party-stack/ontology-spec/query/ir";
import { byteSource, collectByteBlob, makeBlobStorage } from "@party-stack/ontology-storage/blobs";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { expect, test } from "vitest";
import {
    receiptAccess,
    receiptScope,
    CurrentActionAuthorization,
    CurrentExecutionContext,
} from "./policy.js";
import { ownedFixture } from "./testing.js";
import type { OwnedFixtureOptions } from "./testing.js";
import type { OntologyIR } from "@party-stack/ontology-spec";

const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    functions: [],
    context: {
        type: Type.struct({ fields: [{ name: "tenant", displayName: "Tenant", type: Type.string({}) }] }),
    },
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
    ],
    actionTypes: [
        {
            name: "increment",
            displayName: "Increment",
            parameters: [
                {
                    name: "tenantHint",
                    displayName: "Tenant",
                    type: Type.optional({ type: Type.string({}) }),
                    defaultValue: context("tenant"),
                },
            ],
            logic: [],
        },
    ],
};

test("fixed storage bindings scope idempotency by the trusted claims, without requiring context.user", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const tables = yield* Memory.make();
                const blobs = yield* makeBlobStorage({
                    namespace: "partition",
                    tables,
                    attachmentBytesRetentionMode: "authoritative",
                    bytes: {
                        read: () => Effect.succeed(undefined),
                        write: () => Effect.void,
                        delete: () => Effect.void,
                    },
                });
                const options: OwnedFixtureOptions = {
                    namespace: "partition",
                    ir,
                    tables,
                    blobs,
                    mutators: {
                        increment: (tx) =>
                            Effect.gen(function* () {
                                const previous = yield* tx.get("Counter", "one");
                                yield* tx.put("Counter", {
                                    id: "one",
                                    count: Number(previous?.count ?? 0) + 1,
                                });
                            }),
                    },
                };
                const a = yield* ownedFixture({ ...options, context: { tenant: "a" } });
                const b = yield* ownedFixture({ ...options, context: { tenant: "b" } });
                expect(yield* a.resolveActionParameters("increment", {})).toEqual({ tenantHint: "a" });
                expect(
                    yield* a
                        .resolveActionParameters("increment", {})
                        .pipe(Effect.provideService(CurrentExecutionContext, { tenant: "b" }))
                ).toEqual({ tenantHint: "b" });
                const action = { id: "same-id", name: "increment", parameters: {} };
                const receiptA = yield* a.applyAction(action);
                const receiptB = yield* b.applyAction(action);
                expect(receiptA.cursor).not.toBe(receiptB.cursor);
                expect(yield* a.applyAction(action)).toEqual(receiptA);
                expect(yield* a.storage.read((tx) => tx.get("Counter", "one"))).toEqual({
                    id: "one",
                    count: 2,
                });
                const asRole = (role: string) =>
                    ownedFixture({ ...options, context: { user: "same", role } });
                const admin = yield* asRole("admin");
                const viewer = yield* asRole("viewer");
                const saved = yield* admin.applyAction(action);
                expect(saved.affected).toHaveLength(1);
                expect(yield* viewer.applyAction(action)).toEqual({
                    operationId: action.id,
                    outcome: "committed",
                });
                expect(yield* admin.applyAction(action)).toEqual(saved);
                expect(yield* a.storage.read((tx) => tx.get("Counter", "one"))).toMatchObject({ count: 3 });
                expect(
                    yield* Effect.result(ownedFixture({ ...options, context: { user: "" } }))
                ).toMatchObject({
                    _tag: "Failure",
                    failure: { kind: "InvalidConfiguration", retryable: false },
                });
            })
        )
    );
});

test("one storage owner preserves partitioned receipts across authenticated bindings and older owners", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const tables = yield* Memory.make();
                const blobs = yield* makeBlobStorage({
                    namespace: "shared-owner",
                    tables,
                    attachmentBytesRetentionMode: "authoritative",
                    bytes: {
                        read: () => Effect.succeed(undefined),
                        write: () => Effect.void,
                        delete: () => Effect.void,
                    },
                });
                const options: OwnedFixtureOptions = {
                    namespace: "shared-owner",
                    ir,
                    tables,
                    blobs,
                    mutators: {
                        increment: (tx) =>
                            Effect.gen(function* () {
                                const previous = yield* tx.get("Counter", "one");
                                yield* tx.put("Counter", {
                                    id: "one",
                                    count: Number(previous?.count ?? 0) + 1,
                                });
                            }),
                    },
                };
                const schemas = compileEffectSchemas(ir);
                const bind = <A, E, R>(work: Effect.Effect<A, E, R>, tenant: string) =>
                    work.pipe(
                        Effect.provideService(CurrentExecutionContext, { tenant }),
                        Effect.provideService(CurrentActionAuthorization, {
                            scope: receiptScope({ tenant }),
                            access: receiptAccess({ tenant }),
                            parameterSchemas: schemas.actionParameterSchemas,
                            apply: (read, request) =>
                                Effect.succeed({ read, parameters: request.parameters }),
                        })
                    );
                const fixed = yield* ownedFixture({ ...options, context: { tenant: "a" } });
                const action = { id: "same-id", name: "increment", parameters: {} };
                const existing = yield* bind(fixed.applyAction(action), "a");
                const shared = yield* ownedFixture(options);
                expect(yield* bind(shared.applyAction(action), "a")).toEqual(existing);
                const other = yield* bind(shared.applyAction(action), "b");
                expect(other.cursor).not.toBe(existing.cursor);
                expect(yield* bind(shared.applyAction(action), "b")).toEqual(other);
                const legacy = yield* ownedFixture({ ...options, actionScope: "system" });
                const oldAction = { ...action, id: "older-shared-owner" };
                const oldReceipt = yield* bind(legacy.applyAction(oldAction), "a");
                expect(yield* bind(shared.applyAction(oldAction), "a")).toEqual(oldReceipt);
                expect(yield* shared.storage.read((tx) => tx.get("Counter", "one"))).toEqual({
                    id: "one",
                    count: 3,
                });
            })
        )
    );
});

test.each([true, false])(
    "storage owner GC collects orphan bytes and preserves roots (due=%s)",
    async (due) => {
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const tables = yield* Memory.make();
                    const files = new Map<string, Blob>();
                    const blobs = yield* makeBlobStorage({
                        namespace: "maintenance",
                        tables,
                        attachmentBytesRetentionMode: "authoritative",
                        bytes: {
                            read: (id) =>
                                Effect.sync(() => {
                                    const file = files.get(id);
                                    return file && byteSource(file);
                                }),
                            write: (id, input) =>
                                collectByteBlob(input).pipe(
                                    Effect.map((blob) => {
                                        files.set(id, blob);
                                    })
                                ),
                            delete: (id) =>
                                Effect.sync(() => {
                                    files.delete(id);
                                }),
                        },
                    });
                    const backend = yield* ownedFixture({
                        namespace: "maintenance",
                        ir,
                        tables,
                        blobs,
                        maintenance: { intervalMs: (due ? 1 : 2) * 60 * 60_000 },
                    });
                    yield* backend.attachments!.stage!({ id: "orphan" }, new Blob(["orphan"]));
                    yield* backend.attachments!.stage!({ id: "retained" }, new Blob(["retained"]));
                    yield* tables.transaction((tx) => blobs.in(tx).retain("object-reference", ["retained"]));
                    expect(files.size).toBe(2);
                    yield* TestClock.adjust(60 * 60_000);
                    expect(files.size).toBe(due ? 1 : 2);
                    yield* backend.collectGarbage();
                    expect(files.size).toBe(1);
                    expect(yield* blobs.metadata("orphan")).toBeUndefined();
                    expect(yield* blobs.metadata("retained")).toBeDefined();
                })
            ).pipe(Effect.provide(TestClock.layer()))
        );
    }
);
