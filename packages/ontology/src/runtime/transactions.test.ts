import { readObjects } from "@party-stack/ontology-backend";
import { CurrentExecutionContext } from "@party-stack/ontology-backend/policy";
import { objectDocument } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { ownedFixture } from "@party-stack/ontology-backend/testing";
import { Type, Expression, ObjectEdit, type OntologyIR } from "@party-stack/ontology-spec";
import { eq, queryBuilder } from "@party-stack/ontology-spec/query";
import { eq as storageEq, evaluateQuery, field } from "@party-stack/ontology-storage";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Effect, Result } from "effect";
import { expect, test } from "vite-plus/test";
import { adaptSdkHandlers } from "../live/adaptSdkHandlers.js";
import { executeTransactionMutator, withTransactionReads } from "./transactions.js";

type Counter = { id: string; count: number };
const query = queryBuilder<{
    objectTypes: {
        Counter: { primaryKey: "id"; properties: Counter };
        Audit: { primaryKey: "id"; properties: Counter };
    };
    actionTypes: {};
    functions: {};
}>();
const counterById = (id: string) =>
    query
        .from({ c: "Counter" })
        .where(({ c }) => eq(c.id, id))
        .first();

const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    functions: [],
    objectTypes: ["Counter", "Audit"].map((name) => ({
        name,
        displayName: name,
        pluralDisplayName: name,
        primaryKey: "id",
        properties: [
            { name: "id", displayName: "Id", type: Type.string({}) },
            { name: "count", displayName: "Count", type: Type.integer({}) },
        ],
    })),
    actionTypes: ["increment", "reject"].map((name) => ({
        name,
        displayName: name,

        parameters: [],
    })),
};

test("mutator queries lazily read transaction-local persisted rows and earlier writes", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const mutators = {
                increment: (
                    tx: Parameters<typeof executeTransactionMutator>[0]["tx"],
                    action: { id: string; name: string }
                ) =>
                    executeTransactionMutator({
                        ir,
                        tx,
                        name: action.name,
                        parameters: {},
                        operationId: action.id,
                        mutators: {
                            increment: async ({ tx }) => {
                                const previous = await tx.query(counterById("shared"));
                                if (previous)
                                    await tx.mutate.Counter!.update("shared", { count: previous.count + 1 });
                                else await tx.mutate.Counter!.create({ id: "shared", count: 1 });
                                const own = await tx.query(counterById("shared"));
                                expect(own?.count).toBe((previous?.count ?? 0) + 1);
                                await tx.mutate.Audit!.create({ id: String(own!.count), count: own!.count });
                            },
                        },
                    }).pipe(Effect.asVoid),
                reject: (tx: Parameters<typeof executeTransactionMutator>[0]["tx"]) =>
                    executeTransactionMutator({
                        ir,
                        tx,
                        name: "reject",
                        parameters: {},
                        operationId: "reject",
                        mutators: {
                            reject: async ({ tx }) => {
                                await tx.mutate.Counter!.update("shared", { count: 999 });
                                throw new Error("Rejected after mutation");
                            },
                        },
                    }).pipe(Effect.asVoid),
            };
            const backend = yield* ownedFixture({
                namespace: "transaction-query",
                ir,
                tables,
                mutators,
            });
            yield* Effect.all(
                Array.from({ length: 5 }, (_, index) =>
                    backend.applyAction({ id: String(index), name: "increment", parameters: {} })
                ),
                { concurrency: "unbounded" }
            );
            expect((yield* readObjects(backend, objectSubset("Counter"))).rows[0]?.value.count).toBe(5);
            expect((yield* readObjects(backend, objectSubset("Audit"))).rows).toHaveLength(5);
            expect(
                Result.isFailure(
                    yield* Effect.result(
                        backend.applyAction({ id: "reject", name: "reject", parameters: {} })
                    )
                )
            ).toBe(true);
            expect((yield* readObjects(backend, objectSubset("Counter"))).rows[0]?.value.count).toBe(5);
        }).pipe(Effect.scoped)
    );
});

test("action null clears optional properties while omitted inputs preserve existing values", async () => {
    const optional = Type.optional({ type: Type.string({}) });
    const assignments = [{ property: ["label"], value: Expression.inputReference({ name: "label" }) }];
    const nullableIR: OntologyIR = {
        types: [],
        linkTypes: [],
        functions: [],
        objectTypes: [
            {
                name: "Note",
                displayName: "Note",
                pluralDisplayName: "Notes",
                primaryKey: "id",
                properties: [
                    { name: "id", displayName: "Id", type: Type.string({}) },
                    { name: "label", displayName: "Label", type: optional },
                    { name: "payload", displayName: "Payload", type: Type.unknown({}) },
                ],
            },
        ],
        actionTypes: [
            {
                name: "create",
                displayName: "Create",
                parameters: [
                    { name: "id", displayName: "Id", type: Type.string({}) },
                    { name: "label", displayName: "Label", type: optional },
                ],
                program: {
                    kind: "atomic",
                    edits: [
                        ObjectEdit.createObject({
                            objectType: "Note",
                            values: [
                                { property: ["id"], value: Expression.inputReference({ name: "id" }) },
                                ...assignments,
                                { property: ["payload"], value: Expression.literal({ value: null }) },
                            ],
                        }),
                    ],
                },
            },
            {
                name: "update",
                displayName: "Update",
                parameters: [
                    { name: "note", displayName: "Note", type: Type.objectReference({ objectType: "Note" }) },
                    { name: "label", displayName: "Label", type: optional },
                ],
                program: {
                    kind: "atomic",
                    edits: [ObjectEdit.updateObject({ object: { name: "note" }, values: assignments })],
                },
            },
        ],
    };
    await Effect.runPromise(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const execute = (
                tx: Parameters<typeof executeTransactionMutator>[0]["tx"],
                invocation: { id: string; name: string; parameters: Record<string, unknown> }
            ) =>
                executeTransactionMutator({
                    ir: nullableIR,
                    tx,
                    name: invocation.name,
                    operationId: invocation.id,
                    parameters: invocation.parameters,
                }).pipe(Effect.asVoid);
            const backend = yield* ownedFixture({
                namespace: "null-clear",
                ir: nullableIR,
                tables,
                mutators: { create: execute, update: execute },
            });
            yield* backend.applyAction({
                id: "create",
                name: "create",
                parameters: { id: "one", label: null },
            });
            expect((yield* readObjects(backend, objectSubset("Note"))).rows[0]?.value).toEqual({
                id: "one",
                label: undefined,
                payload: null,
            });
            yield* backend.applyAction({
                id: "set",
                name: "update",
                parameters: { note: "one", label: "Present" },
            });
            yield* backend.applyAction({ id: "omit", name: "update", parameters: { note: "one" } });
            expect((yield* readObjects(backend, objectSubset("Note"))).rows[0]?.value.label).toBe("Present");
            yield* backend.applyAction({
                id: "clear",
                name: "update",
                parameters: { note: "one", label: null },
            });
            expect((yield* readObjects(backend, objectSubset("Note"))).rows[0]?.value.label).toBeUndefined();
        }).pipe(Effect.scoped)
    );
});

test("transaction query preparation narrows repeated point queries and keyed mutations instead of loading a type", async () => {
    const calls: unknown[] = [];
    const rows = ["one", "two"].map((id, index) => ({ key: id, value: { id, count: index + 1 } }));
    const tx = {
        get: (_type: string, key: string | number) =>
            Effect.sync(() => {
                calls.push(key);
                return rows.find((row) => row.key === key)?.value;
            }),
        loadSubset: (_type: string, query?: import("@party-stack/ontology-storage").Query) =>
            Effect.sync(() => {
                expect(query?.where).toBeDefined();
                calls.push(query);
                return evaluateQuery(rows, query);
            }),
        put: () => Effect.void,
        patch: () => Effect.void,
        delete: () => Effect.void,
    };
    await Effect.runPromise(
        executeTransactionMutator({
            ir,
            tx,
            name: "increment",
            parameters: {},
            operationId: "precise",
            mutators: {
                increment: async ({ tx }) => {
                    for (const id of ["one", "two", "one"]) {
                        const row = await tx.query(
                            query.from({ row: "Counter" }).where(({ row }) => eq(row.id, id))
                        );
                        expect(row).toHaveLength(1);
                        expect(row[0]!.count).toBe(id === "one" ? 1 : 2);
                    }
                    await tx.mutate.Counter!.update("one", { count: 3 });
                    await tx.mutate.Audit!.create({ id: "new", count: 3 });
                },
            },
        })
    );
    expect(calls).toEqual([
        { where: storageEq(field("id"), "one") },
        { where: storageEq(field("id"), "two") },
        "one",
        "new",
    ]);
});

test("transaction queries prepare only referenced sources and keep repeated reads in one snapshot", async () => {
    const loaded: string[] = [];
    const read = {
        get: () => Effect.succeed(undefined),
        loadSubset: (type: string) =>
            Effect.sync(() => {
                loaded.push(type);
                if (type !== "Counter") throw new Error("Unreferenced source loaded");
                return [{ key: "one", value: { id: "one", count: 1 } }];
            }),
    };
    await Effect.runPromise(withTransactionReads(ir, read, {}, () => Effect.void));
    expect(loaded).toEqual([]);
    let late!: () => Promise<unknown>;
    await Effect.runPromise(
        withTransactionReads(ir, read, {}, (tx) =>
            Effect.promise(async () => {
                const q = query
                    .from({ counter: "Counter" })
                    .select(({ counter }) => ({ count: counter.count }));
                const [first, second] = await Promise.all([tx.query(q), tx.query(q)]);
                expect(first).toEqual([{ count: 1 }]);
                expect(second).toEqual(first);
                late = () => tx.query(q);
            })
        )
    );
    await expect(late()).rejects.toMatchObject({ kind: "Internal" });
    expect(loaded).toEqual(["Counter"]);
});

test("correlated transaction queries and limited includes read only matching rows through the shared executor", async () => {
    const calls: { type: string; query?: import("@party-stack/ontology-storage").Query }[] = [];
    const rows = {
        Counter: [
            { key: "one", value: { id: "one", count: 1 } },
            { key: "two", value: { id: "two", count: 2 } },
            { key: "unrelated", value: { id: "unrelated", count: 3 } },
        ],
        Audit: [
            { key: "audit-one", value: { id: "audit-one", count: 1 } },
            { key: "audit-two", value: { id: "audit-two", count: 1 } },
            { key: "audit-three", value: { id: "audit-three", count: 2 } },
            { key: "audit-four", value: { id: "audit-four", count: 2 } },
            { key: "unrelated", value: { id: "unrelated", count: 3 } },
        ],
    };
    const read = {
        get: () => Effect.succeed(undefined),
        loadSubset: (type: string, query?: import("@party-stack/ontology-storage").Query) =>
            Effect.sync(() => {
                calls.push({ type, query });
                return evaluateQuery(rows[type as keyof typeof rows], query);
            }),
    };
    await Effect.runPromise(
        withTransactionReads(ir, read, {}, (tx) =>
            Effect.promise(async () => {
                const joined = await tx.query(
                    query
                        .from({ counter: "Counter" })
                        .where(({ counter }) => eq(counter.id, "one"))
                        .select(({ counter }) => ({
                            id: counter.id,
                            audits: query
                                .from({ audit: "Audit" })
                                .where(({ audit }) => eq(audit.count, counter.count))
                                .select(({ audit }) => ({ id: audit.id })),
                        }))
                );
                expect(joined).toEqual([{ id: "one", audits: [{ id: "audit-one" }, { id: "audit-two" }] }]);
                const included = await tx.query(
                    query
                        .from({ counter: "Counter" })
                        .where(({ counter }) => eq(counter.id, "two"))
                        .select(({ counter }) => ({
                            id: counter.id,
                            audits: query
                                .from({ audit: "Audit" })
                                .where(({ audit }) => eq(audit.count, counter.count))
                                .orderBy(({ audit }) => audit.id, "desc")
                                .limit(1)
                                .select(({ audit }) => ({ id: audit.id })),
                        }))
                );
                expect(included).toEqual([{ id: "two", audits: [{ id: "audit-three" }] }]);
                const parameterized = query({ inputs: { id: Type.string({}) } })
                    .from({ row: "Counter" })
                    .where(({ row, $inputs }) => eq(row.id, $inputs.id))
                    .first();
                const result = await tx.query(
                    { chosen: parameterized, other: counterById("two") },
                    { inputs: { id: "one" } }
                );
                expect(result).toEqual({ chosen: { id: "one", count: 1 }, other: { id: "two", count: 2 } });
                const raw = await tx.query(
                    objectDocument(objectSubset("Counter", { where: storageEq(field("id"), "two") }), ["id"])
                );
                expect(raw).toEqual({ rows: [{ id: "two" }] });
            })
        )
    );
    expect(calls.filter(({ type }) => type === "Counter").every(({ query }) => query?.where)).toBe(true);
    const childCalls = calls.filter(({ type }) => type === "Audit");
    expect(childCalls.length).toBeGreaterThan(0);
    expect(
        childCalls.every(({ query }) => query?.where),
        JSON.stringify(calls)
    ).toBe(true);
});

test("SDK handlers share declarative writes and use the request context before the backend default", async () => {
    const definition: OntologyIR = {
        ...ir,
        functions: [{ name: "actor", displayName: "Actor", parameters: [], returnType: Type.string({}) }],
        actionTypes: ["create", "createAndEdit"].map((name) => ({
            name,
            displayName: name,
            parameters: [{ name: "id", displayName: "ID", type: Type.string({}) }],
            program: {
                kind: "atomic",
                edits: [
                    ObjectEdit.createObject({
                        objectType: "Counter",
                        values: [
                            { property: ["id"], value: Expression.inputReference({ name: "id" }) },
                            { property: ["count"], value: Expression.literal({ value: 1 }) },
                        ],
                    }),
                ],
            },
        })),
    };
    const actors: unknown[] = [];
    const handlers = adaptSdkHandlers({
        ir: definition,
        mutators: {
            createAndEdit: async ({ tx, args, context }) => {
                actors.push(context.actor);
                await tx.mutate.Counter!.update(String(args.id), { count: 2 });
            },
        },
        functions: { actor: ({ context }) => context.actor },
    });
    expect(Object.keys(handlers.mutators)).toEqual(["createAndEdit"]);
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const backend = yield* ownedFixture({
                    tables: yield* Memory.make(),
                    namespace: "handlers",
                    ir: definition,
                    context: { actor: "default" },
                    ...handlers,
                });
                const asCaller = Effect.provideService(CurrentExecutionContext, { actor: "caller" });
                const run = (id: string, name: string) =>
                    backend.applyAction({ id, name, parameters: { id } });
                yield* run("one", "create");
                yield* run("two", "createAndEdit");
                yield* run("three", "createAndEdit").pipe(asCaller);
                expect(actors).toEqual(["default", "caller"]);
                expect(yield* backend.executeFunction("actor", {}).pipe(asCaller)).toBe("caller");
                expect(yield* backend.executeFunction("actor", {})).toBe("default");
                const counts = yield* backend.storage.read((tx) =>
                    Effect.forEach(["one", "two", "three"], (id) =>
                        Effect.map(tx.get("Counter", id), (row) => row?.count)
                    )
                );
                expect(counts).toEqual([1, 2, 2]);
            })
        )
    );
});

test("a function sees a fresh snapshot on each query, including repeated reads of the same document", async () => {
    let revision = 0;
    const unavailable = () => Effect.die("A statement must use the supplied snapshot");
    await Effect.runPromise(
        withTransactionReads(
            ir,
            {
                get: unavailable,
                loadSubset: unavailable,
                snapshot: (run) =>
                    Effect.suspend(() => {
                        const count = ++revision;
                        return run({
                            get: unavailable,
                            loadSubset: () => Effect.succeed([{ key: "one", value: { id: "one", count } }]),
                        });
                    }),
            },
            {},
            (tx) =>
                Effect.promise(async () => {
                    const q = query
                        .from({ counter: "Counter" })
                        .select(({ counter }) => ({ count: counter.count }));
                    expect(revision).toBe(0);
                    expect(await tx.query(q)).toEqual([{ count: 1 }]);
                    expect(await tx.query(q)).toEqual([{ count: 2 }]);
                    expect(revision).toBe(2);
                })
        )
    );
});
