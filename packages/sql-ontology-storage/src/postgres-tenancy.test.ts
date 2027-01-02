import * as PgClient from "@effect/sql-pg/PgClient";
import { queryData, readObjects } from "@party-stack/ontology-backend";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { makeHost, type BoundOntology } from "@party-stack/ontology-host";
import {
    implementOntology,
    privateAction,
    recordExpression,
    ObjectEdit,
    exportedOntology,
    provide,
    owned,
    isolated,
    pooled,
    schema as s,
    type OntologyReference,
} from "@party-stack/ontology-spec";
import { continueDelivery, createOntology, updateObject } from "@party-stack/ontology-spec/program";
import { sub, selectField, field, literal, input } from "@party-stack/ontology-spec/query/ir";
import { build, generateMigration } from "@party-stack/ontology-storage/module";
import { MemoryBlobBytesStore, Platform } from "@party-stack/runtime";
import { Effect, Layer, Redacted } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import { expect, inject, test } from "vitest";
import { postgresPartition, postgresPlatform, type PostgresPartition } from "./postgres-tenancy.js";

const url = inject("postgresUrl");
const fields = { id: s.string(), body: s.string() };
const definition = (v2: boolean) =>
    s.ontology({
        id: "pad",
        user: s.string(),
        context: { type: s.struct({ tenant: s.string() }) },
        objectTypes: {
            Entry: s.objectType({
                primaryKey: "id",
                properties: { ...fields, ...(v2 ? { tag: s.optional(s.string()) } : {}) },
            }),
        },
        actionTypes: ({ createObject }) => ({
            add: s.actionType({
                parameters: fields,
                program: ({ id, body }) => [createObject("Entry", { id, body })],
            }),
        }),
    });
const first = definition(false),
    second = definition(true);
const directory = s.ontology({
    id: "directory",
    user: s.string(),
    context: { type: s.struct({ tenant: s.string() }) },
    objectTypes: {
        Page: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), pad: s.ontologyReference(first) },
        }),
    },
    actionTypes: ({ createObject }) => ({
        add: s.actionType({
            parameters: { id: s.string() },
            program: ({ id }) => [createObject("Page", { id, pad: createOntology(first) })],
        }),
    }),
});
const home = implementOntology(directory);
const v1 = build(provide(home, { pad: owned(implementOntology(first), { storage: pooled() }) }));
const v2 = build(
    provide(home, {
        pad: owned(
            implementOntology(second, {
                migrations: [generateMigration(first, second)],
                indexes: ({ ordered }) => ({ byBody: ordered("Entry", (entry) => [entry.body]) }),
            }),
            { storage: pooled() }
        ),
    })
);
const openPad = Effect.fnUntraced(function* (root: BoundOntology, id: string, create = false) {
    if (create) yield* root.backend.applyAction({ name: "add", id, parameters: { id } });
    const result = yield* queryData(root.backend, {
        select: [
            sub("pages", {
                from: { source: { objectType: "Page" }, binding: "p" },
                select: ["id", "pad"].map((fieldName) => selectField(fieldName, field("p", fieldName))),
            }),
        ],
    });
    const ref = (result.pages as { id: string; pad: OntologyReference }[]).find((row) => row.id === id)!.pad;
    return yield* root.open(ref);
});
const rows = objectSubset("Entry");
const user = (tenant: string) => ({ tenant, user: "sam" });
const entry = (body: string) => ({ name: "add", id: "save", parameters: { id: "1", body } });

const tenants = Effect.fnUntraced(function* () {
    const scope = crypto.randomUUID();
    const opens: PostgresPartition[] = [];
    const pools: string[] = [];
    const roles = new Map<string, string>();
    const admin = yield* SqlClient.SqlClient;
    // Only this fixture has DDL privileges over other tenants. Every runtime
    // connection authenticates as an independent, non-administrator role.
    const platform = () =>
        postgresPlatform({
            scope,
            connect: ({ schema }) =>
                Layer.unwrap(
                    Effect.gen(function* () {
                        pools.push(schema);
                        if (!roles.has(schema)) {
                            const password = crypto.randomUUID();
                            yield* admin.unsafe(`CREATE ROLE "${schema}" LOGIN PASSWORD '${password}'`);
                            roles.set(schema, password);
                            yield* admin.unsafe(`CREATE SCHEMA "${schema}" AUTHORIZATION "${schema}"`);
                        }
                        const endpoint = new URL(url);
                        endpoint.username = schema;
                        endpoint.password = roles.get(schema)!;
                        return PgClient.layer({
                            url: Redacted.make(endpoint.href),
                            startupParameters: { search_path: schema },
                            maxConnections: 3,
                        });
                    })
                ),
            resources: (partition) =>
                Effect.sync(() => {
                    opens.push(partition);
                    return { blobBytes: new MemoryBlobBytesStore() };
                }),
        });
    yield* Effect.addFinalizer(() =>
        Effect.forEach([...roles.keys()], (schema) =>
            Effect.gen(function* () {
                yield* admin.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
                yield* admin.unsafe(`DROP ROLE "${schema}"`);
            })
        ).pipe(Effect.orDie)
    );
    return { admin, platform, opens, pools };
});

test("tenant logins isolate resumed deployments, action receipts and native index upgrades on one database", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const { admin, platform, opens, pools } = yield* tenants();
                const firstRun = Effect.gen(function* () {
                    const host = yield* makeHost();
                    for (const tenant of ["alpha", "beta"]) yield* host.deploy(tenant, v1);
                    const red = yield* (yield* host.bind("alpha", directory)).get(user("alpha"));
                    const blue = yield* (yield* host.bind("beta", directory)).get(user("beta"));
                    const a = yield* openPad(red, "main", true);
                    const b = yield* openPad(blue, "main", true);
                    const another = yield* openPad(red, "other", true);
                    const save = (view: typeof a, body: string) => view.backend.applyAction(entry(body));
                    yield* Effect.all([save(a, "red"), save(b, "blue"), save(another, "yellow")], {
                        concurrency: "unbounded",
                    });
                    expect(pools).toHaveLength(3); // control plane + two active tenants
                    expect(opens).toHaveLength(6); // catalog, two directories, three pads
                    const [, , , alpha, beta, other] = opens;
                    expect(alpha!.schema).not.toBe(beta!.schema);
                    expect(other!.schema).toBe(alpha!.schema);
                    expect(other!.prefix).not.toBe(alpha!.prefix);
                    expect(other!.tablePrefix).toBe(alpha!.tablePrefix);
                    expect(beta!.tablePrefix).not.toBe(alpha!.tablePrefix);
                    const relations = (partition: PostgresPartition) => admin<{
                        tablename: string;
                    }>`SELECT tablename FROM pg_tables
                        WHERE schemaname=${partition.schema} AND starts_with(tablename,${partition.tablePrefix.slice(0, 20) + "_o_"})`;
                    const [sharedEntries] = yield* relations(alpha!);
                    expect(yield* relations(alpha!)).toHaveLength(1);
                    expect(
                        yield* admin`SELECT table_name FROM ${admin(alpha!.schema)}.${admin(sharedEntries!.tablename)} GROUP BY table_name`
                    ).toHaveLength(2);
                    for (const [view, body] of [
                        [a, "red"],
                        [b, "blue"],
                        [another, "yellow"],
                    ] as const) {
                        expect((yield* readObjects(view.backend, rows)).rows).toMatchObject([
                            { value: { body } },
                        ]);
                    }
                    const grants = yield* admin<{
                        allowed: boolean;
                    }>`SELECT has_schema_privilege(${alpha!.schema}::name,${beta!.schema}::text,'USAGE') AS allowed`;
                    expect(grants[0]?.allowed).toBe(false);
                    for (const tenant of ["alpha", "beta"]) yield* host.deploy(tenant, v2, { expected: 1 });
                    const next = yield* host.bind("alpha", directory);
                    const upgraded = yield* openPad(yield* next.get(user("alpha")), "main");
                    expect((yield* readObjects(upgraded.backend, rows)).rows).toMatchObject([
                        { value: { body: "red" } },
                    ]);
                    expect(yield* Effect.isFailure(a.backend.applyAction(entry("stale")))).toBe(true);
                    const nativeIndexes = (partition: PostgresPartition) =>
                        admin`SELECT indexname FROM pg_indexes WHERE schemaname=${partition.schema} AND starts_with(indexname,${partition.tablePrefix.slice(0, 20) + "_a_"})`;
                    expect((yield* nativeIndexes(alpha!)).length).toBeGreaterThan(0);
                    expect(yield* nativeIndexes(beta!)).toHaveLength(0);
                    // The older shape is live until the last sibling upgrades.
                    expect(yield* relations(alpha!)).toHaveLength(2);
                    const upgradedOther = yield* openPad(yield* next.get(user("alpha")), "other");
                    expect((yield* readObjects(upgradedOther.backend, rows)).rows).toMatchObject([
                        { value: { body: "yellow" } },
                    ]);
                    const finalRelations = yield* relations(alpha!);
                    expect(finalRelations).toHaveLength(1);
                    expect(finalRelations[0]).not.toEqual(sharedEntries);
                    expect(yield* nativeIndexes(alpha!)).toHaveLength(1);
                    expect(
                        yield* admin`SELECT table_name FROM ${admin(alpha!.schema)}.${admin(finalRelations[0]!.tablename)} GROUP BY table_name`
                    ).toHaveLength(2);
                });
                yield* firstRun.pipe(Effect.scoped, Effect.provide(platform()));
                // No deploy call on restart. The second tenant skipped the rollout
                // entirely, so this first read must finish its own upgrade.
                yield* Effect.gen(function* () {
                    const host = yield* makeHost();
                    for (const [tenant, pad, value] of [
                        ["beta", "main", "blue"],
                        ["alpha", "main", "red"],
                        ["alpha", "other", "yellow"],
                    ] as const) {
                        const { backend } = yield* openPad(
                            yield* (yield* host.bind(tenant, directory)).get(user(tenant)),
                            pad
                        );
                        expect((yield* readObjects(backend, rows)).rows).toEqual([
                            { key: "1", value: { id: "1", body: value } },
                        ]);
                        expect((yield* backend.applyAction(entry(value))).outcome).toBe("committed");
                        expect((yield* readObjects(backend, rows)).rows).toHaveLength(1);
                    }
                }).pipe(Effect.scoped, Effect.provide(platform()));
                expect(pools).toHaveLength(6);
            })
        ).pipe(Effect.provide(PgClient.layer({ url: Redacted.make(url) })))
    );
}, 30_000);

test("rejects missing or unscoped PostgreSQL routing before creating application tables", async () => {
    const partition = { owner: "tenant; DROP SCHEMA public", namespace: "a".repeat(256) };
    expect(postgresPartition("test", partition).schema).toMatch(/^ps_[a-f0-9]{48}$/);
    const result = await Effect.runPromise(
        Effect.gen(function* () {
            const platform = yield* Platform;
            return yield* Effect.result(platform.acquire(partition));
        }).pipe(
            Effect.scoped,
            Effect.provide(
                postgresPlatform({
                    scope: "test",
                    connect: () => PgClient.layer({ url: Redacted.make(url) }),
                    resources: () => Effect.die("Storage was opened under the wrong role"),
                })
            )
        )
    );
    expect(result).toMatchObject({ _tag: "Failure", failure: { operation: "postgres.tenant" } });
});

test("a stored reference reopens the right pad after closing every host, runtime and tenant pool", async () => {
    const release = v1;
    const query = {
        select: [
            sub("pages", {
                from: { source: { objectType: "Page" }, binding: "page" },
                select: [selectField("pad", field("page", "pad"))],
            }),
        ],
    };
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const { platform, pools, opens } = yield* tenants();
                const firstOpen = yield* Effect.gen(function* () {
                    const host = yield* makeHost();
                    yield* host.deploy("docs", release);
                    const home = yield* (yield* host.bind("docs", directory)).get(user("one"));
                    yield* home.backend.applyAction({ id: "create", name: "add", parameters: { id: "a" } });
                    const result = yield* queryData(home.backend, query);
                    const ref = (result.pages as { pad: OntologyReference }[])[0]!.pad;
                    expect(opens).toHaveLength(2);
                    const pad = yield* home.open(ref);
                    yield* pad.backend.applyAction(entry("persisted"));
                    expect(pools).toHaveLength(2);
                    expect(opens).toHaveLength(3);
                    expect(opens[2]!.schema).toBe(opens[1]!.schema);
                    expect(opens[2]!.prefix).not.toBe(opens[1]!.prefix);
                    return ref;
                }).pipe(Effect.scoped, Effect.provide(platform()));
                yield* Effect.gen(function* () {
                    const host = yield* makeHost();
                    const group = yield* host.bind("docs", directory);
                    const home = yield* group.get(user("one"));
                    const result = yield* queryData(home.backend, query);
                    expect(result.pages).toEqual([{ pad: firstOpen }]);
                    const reopened = yield* home.open(firstOpen);
                    expect((yield* readObjects(reopened.backend, rows)).rows).toEqual([
                        { key: "1", value: { id: "1", body: "persisted" } },
                    ]);
                    yield* host.deploy("docs-2", release);
                    const other = yield* (yield* host.bind("docs-2", directory)).get(user("two"));
                    const count = opens.length;
                    expect(yield* Effect.isFailure(other.open(firstOpen))).toBe(true);
                    expect(opens).toHaveLength(count);
                }).pipe(Effect.scoped, Effect.provide(platform()));
            })
        ).pipe(Effect.provide(PgClient.layer({ url: Redacted.make(url) })))
    );
}, 30_000);

test("one catalog deployment isolates workspace schemas and shares each workspace's document tables", async () => {
    const catalog = s.ontology({
        id: "catalog",
        user: s.string(),
        context: { type: s.struct({ tenant: s.string() }) },
        objectTypes: {
            Workspace: s.objectType({
                primaryKey: "id",
                properties: { id: s.string(), library: s.ontologyReference(directory) },
            }),
        },
        actionTypes: ({ createObject }) => ({
            register: s.actionType({
                parameters: { id: s.string() },
                program: ({ id }) => [createObject("Workspace", { id, library: createOntology(directory) })],
            }),
        }),
    });
    const app = provide(implementOntology(catalog), {
        directory: provide(owned(home, { storage: isolated() }), {
            pad: owned(implementOntology(first), { storage: pooled() }),
        }),
    });
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const { platform, opens, admin } = yield* tenants();
                const saved = yield* Effect.gen(function* () {
                    const host = yield* makeHost();
                    yield* host.deploy("workspaces", build(app));
                    // Both references come from the exact same authenticated root.
                    const root = yield* (yield* host.bind("workspaces", catalog)).get(user("catalog"));
                    for (const id of ["one", "two"])
                        yield* root.backend.applyAction({ name: "register", id, parameters: { id } });
                    const result = yield* queryData(root.backend, {
                        select: [
                            sub("workspaces", {
                                from: { source: { objectType: "Workspace" }, binding: "w" },
                                select: [selectField("library", field("w", "library"))],
                            }),
                        ],
                    });
                    const refs = (result.workspaces as { library: OntologyReference }[]).map(
                        (w) => w.library
                    );
                    expect(refs).toHaveLength(2);
                    expect(refs[0]?.source).toMatchObject({ objectType: "Workspace" });
                    expect(opens).toHaveLength(2);
                    const a = yield* root.open(refs[0]!);
                    const b = yield* root.open(refs[1]!);
                    expect(new Set(opens.map((p) => p.schema)).size).toBe(4);
                    const a1 = yield* openPad(a, "left", true);
                    const b1 = yield* openPad(b, "left", true);
                    const a2 = yield* openPad(a, "right", true);
                    const [, , left, right, pad, peer, other] = opens;
                    expect(pad!.schema).toEqual(left!.schema);
                    expect(peer!.schema).toEqual(right!.schema);
                    expect(pad!.schema).not.toEqual(peer!.schema);
                    expect(pad!.tablePrefix).toEqual(other!.tablePrefix);
                    expect(pad!.namespace).not.toEqual(other!.namespace);
                    expect(pad!.prefix).not.toEqual(other!.prefix);
                    expect(
                        yield* admin`SELECT tablename FROM pg_tables WHERE schemaname=${pad!.schema} AND starts_with(tablename,${pad!.tablePrefix.slice(0, 20) + "_o_"})`
                    ).toHaveLength(1);
                    for (const [target, body] of [
                        [a1, "a1"],
                        [b1, "b1"],
                        [a2, "a2"],
                    ] as const)
                        yield* target.backend.applyAction(entry(body));
                    return refs;
                }).pipe(Effect.scoped, Effect.provide(platform()));
                yield* Effect.gen(function* () {
                    const host = yield* makeHost();
                    const root = yield* (yield* host.bind("workspaces", catalog)).get(user("catalog"));
                    for (const [ref, id, body] of [
                        [saved[0]!, "left", "a1"],
                        [saved[1]!, "left", "b1"],
                        [saved[0]!, "right", "a2"],
                    ] as const) {
                        const doc = yield* openPad(yield* root.open(ref), id);
                        expect((yield* readObjects(doc.backend, rows)).rows).toMatchObject([
                            { value: { body } },
                        ]);
                    }
                }).pipe(Effect.scoped, Effect.provide(platform()));
            })
        ).pipe(Effect.provide(PgClient.layer({ url: Redacted.make(url) })))
    );
}, 30_000);

test("object-owned continuations share a wait and resume across a cold PostgreSQL host", async () => {
    // The owner arms a delivery in the same transaction that records its current status.
    const summary = { id: s.string(), status: s.string() };
    const job = { ...summary, next: s.optional(s.subscription()) };
    const event = { ...summary, delivery: s.optional(s.string()) };
    const log = s.ontology({
        id: "print-history",
        objectTypes: { Job: s.objectType({ primaryKey: "id", properties: job }) },
        actionTypes: (actions) => ({
            accepted: s.actionType({
                parameters: event,
                program: ({ delivery, ...fields }) => [
                    actions.createObject("Job", { ...fields, next: continueDelivery(delivery) }),
                ],
            }),
            changed: s.actionType({
                parameters: { ...event, id: actions.objectReference("Job") },
                program: ({ id, delivery, ...changes }) => [
                    updateObject(id, { ...changes, next: continueDelivery(delivery) }),
                ],
            }),
        }),
    });
    const selection = { objectTypes: { Job: ["id", "status"] } };
    const history = exportedOntology(log, selection);
    const printer = {
        name: "printer",
        state: implementOntology(log),
        exports: selection,
        receive: { accepted: "accepted", changed: "changed" },
    };
    const message = (actionType: string) =>
        recordExpression({
            subscription: recordExpression({
                actionType: literal(actionType),
                parameters: recordExpression({ id: input("id") }),
            }),
        });
    const queue = s.ontology({
        id: "printer",
        user: s.string(),
        objectTypes: {
            Ready: s.objectType({ primaryKey: "id", properties: { id: s.string() } }),
            Printed: s.objectType({ primaryKey: "id", properties: { id: s.string() } }),
        },
        actionTypes: ({ createObject }) => ({
            submit: s.actionType({
                parameters: { id: s.string() },
                returnType: s.struct({ id: s.string() }),
            }),
            release: s.actionType({
                parameters: { id: s.string() },
                program: (p) => [createObject("Ready", p)],
            }),
        }),
    });
    const graph = build(
        implementOntology(queue, {
            actionTypes: {
                submit: privateAction(
                    printer,
                    (_, parameters) => ({
                        parameters,
                        start: message("wait"),
                        actions: {
                            wait: {
                                parameters,
                                request: {
                                    kind: "waitFor",
                                    query: {
                                        select: [
                                            sub("ready", {
                                                from: { source: { objectType: "Ready" }, binding: "r" },
                                                select: [selectField("id", field("r", "id"))],
                                            }),
                                        ],
                                    },
                                },
                                onResult: message("print"),
                            },
                            print: {
                                parameters,
                                request: {
                                    kind: "atomic",
                                    edits: [
                                        ObjectEdit.createObject({
                                            objectType: "Printed",
                                            values: [{ property: ["id"], value: input("id") }],
                                        }),
                                    ],
                                },
                                onResult: recordExpression({}),
                            },
                        },
                    }),
                    { receipt: "id" }
                ),
            },
        })
    );
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const { platform } = yield* tenants();
                const batch = Array.from({ length: 6 }, (_, n) => String(n));
                const open = Effect.fnUntraced(function* (fresh: boolean) {
                    const host = yield* makeHost();
                    if (fresh) yield* host.deploy("print", graph);
                    const root = yield* (yield* host.bind("print", queue)).get({ user: "sam" });
                    const logView = yield* root.openExport(history);
                    const submit = (id: string) =>
                        root.backend.applyAction({ id: "submit-" + id, name: "submit", parameters: { id } });
                    const verify = Effect.fnUntraced(function* (status: string) {
                        for (let i = 0; i < 160; i++) {
                            const result = yield* readObjects(logView.backend, objectSubset("Job"));
                            if (
                                result.rows.length === batch.length &&
                                result.rows.every(({ value }) => value.status === status)
                            )
                                return;
                            if (i === 159)
                                expect(result.rows.map(({ value }) => value.status)).toEqual(
                                    batch.map(() => status)
                                );
                            yield* Effect.sleep(30);
                        }
                    });
                    return { verify, submit, backend: root.backend };
                });
                const initial = yield* Effect.gen(function* () {
                    const { submit, verify } = yield* open(true);
                    const receipts = yield* Effect.forEach(batch, submit, { concurrency: 3 });
                    yield* verify("waiting");
                    return receipts.map((r) => r.result);
                }).pipe(Effect.scoped, Effect.provide(platform()));
                yield* Effect.gen(function* () {
                    const { backend, submit, verify } = yield* open(false);
                    yield* verify("waiting");
                    yield* backend.applyAction({
                        name: "release",
                        id: "release",
                        parameters: { id: "ready" },
                    });
                    yield* verify("completed");
                    const duplicate = yield* Effect.forEach(batch, submit, { concurrency: 3 });
                    expect(duplicate.map((r) => r.result)).toEqual(initial);
                    expect(
                        new Set((yield* readObjects(backend, objectSubset("Printed"))).rows.map((r) => r.key))
                    ).toEqual(new Set(batch));
                }).pipe(Effect.scoped, Effect.provide(platform()));
            })
        ).pipe(Effect.provide(PgClient.layer({ url: Redacted.make(url) })))
    );
}, 30_000);
