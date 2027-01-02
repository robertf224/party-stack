import { it } from "@effect/vitest";
import { readObjects } from "@party-stack/ontology-backend";
import { executeAction } from "@party-stack/ontology-backend/actions";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { ownedFixture } from "@party-stack/ontology-backend/testing";
import { inputPath, Type, Expression, recordExpression } from "@party-stack/ontology-spec";
import * as q from "@party-stack/ontology-spec/query/ir";
import { transactionError } from "@party-stack/ontology-storage/driver";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Table, eq, field, type TablesService } from "@party-stack/ontology-storage/tables";
import { notesUpgradeFixture } from "@party-stack/ontology-storage/testing";
import { INTERNET, makeNetworkConnectivity } from "@party-stack/runtime";
import { Effect, Exit, Scope } from "effect";
import { expect } from "vite-plus/test";
import { makeReplica as managedReplica } from "./service.js";
import { pinDefinitionKey, pinRecordKey } from "./systemOntology.js";
import { makeReplica, replicaStateSource } from "./testing.js";
import type { ReplicaOptions } from "./testing.js";
import type { OntologyBackendService } from "@party-stack/ontology-backend";
import type { PendingAction } from "@party-stack/ontology-backend/protocol";
import type { ReleaseManifest } from "@party-stack/ontology-spec";

const { notes, v1, v2, contentAndPins } = notesUpgradeFixture;
const oldRequest = { id: "offline", name: "edit", parameters: { note: "a", body: "offline edit" } };
const request = { ...oldRequest, parameters: { note: "a", content: "offline edit" } };
const namespace = "upgrade";
const all = { objectType: "Note" };
const table = <A>(part: string) => Table.make<A>({ name: JSON.stringify(["replica", namespace, part]) });
const actions = table<PendingAction>("outbox");
const original = { id: "a", body: "original" };
const create = { id: "seed", name: "create", parameters: original };

const setup = Effect.fnUntraced(function* (customActions?: ReadonlySet<string>) {
    const remote = { namespace: "server", tables: yield* Memory.make() };
    const first = yield* ownedFixture({ ...remote, module: v1 });
    yield* first.applyAction(create);
    const tables = yield* Memory.make();
    const open = (
        backend: OntologyBackendService,
        module?: ReleaseManifest,
        settings?: Partial<ReplicaOptions>
    ) => {
        const ir = (module ?? v1).ontology;
        return makeReplica({
            namespace,
            tables,
            backend,
            ir,
            startSync: false,
            onDefinitionChange: module ? { migrate: module } : "error",
            execute: (tx, request, settings) =>
                executeAction({ ir, tx, request, resolveOnly: settings?.optimistic === false }).pipe(
                    Effect.map((result) => result.parameters)
                ),
            ...settings,
        });
    };
    const owner = yield* Scope.fork(yield* Effect.scope);
    const local = yield* Scope.provide(open(first, undefined, { customActions }), owner);
    yield* Scope.provide(local.demand(all), owner);
    yield* local.syncSubset(all);
    yield* local.pin("Note", "a", true);
    yield* local.enqueue(oldRequest);
    yield* Scope.close(owner, Exit.void);
    return { open, first, tables, remote };
});

it.effect(
    "migration changes confirmed rows, replays one prediction and leaves fresh coverage to the source",
    () =>
        Effect.gen(function* () {
            const { open, tables, remote } = yield* setup();
            const second = yield* ownedFixture({ ...remote, module: contentAndPins });
            yield* second.applyAction({ id: "pin", name: "pin", parameters: { note: "a" } });
            const owner = yield* Scope.fork(yield* Effect.scope);
            const migrated = yield* Scope.provide(open(second, contentAndPins), owner);
            expect(yield* migrated.confirmed.get("Note", "a")).toEqual({
                id: "a",
                content: "original",
                pinned: false,
            });
            expect(yield* migrated.loadSubset("Note")).toEqual([
                { key: "a", value: { id: "a", content: "offline edit", pinned: false } },
            ]);
            expect(yield* migrated.pending).toMatchObject([{ invocation: request, attempts: 0 }]);
            expect(yield* migrated.readCovered(all)).toBeUndefined();
            expect(yield* tables.get(table("outbox-submission"), "offline")).toMatchObject({
                revision: "1",
                invocation: oldRequest,
            });
            expect(yield* migrated.collectGarbage({ minUnusedAgeMs: 0 })).toBe(0);
            expect(yield* tables.keys(table("pins"))).toHaveLength(1);
            yield* Scope.close(owner, Exit.void);
            const reopened = yield* open(second, contentAndPins);
            yield* reopened.enqueue(request);
            expect((yield* reopened.pending).length).toBe(1);
            yield* reopened.demand(all);
            yield* reopened.syncOnce;
            expect(yield* reopened.pending).toEqual([]);
            expect(yield* tables.keys(table("outbox-submission"))).toEqual([]);
            expect(yield* reopened.confirmed.get("Note", "a")).toEqual({
                id: "a",
                content: "offline edit",
                pinned: true,
            });
        })
);

for (const state of ["sending", "acknowledged"] as const)
    it.effect(
        `a crash at ${state} keeps receipt identity across an upgrade without overwriting a newer edit`,
        () =>
            Effect.gen(function* () {
                const { first, open, tables, remote } = yield* setup();
                const entry = (yield* tables.get(actions, "offline"))!;
                const receipt = yield* first.applyAction(entry.invocation);
                yield* tables.put(actions, "offline", {
                    ...entry,
                    state,
                    attempts: 1,
                    ...(state === "acknowledged" && { receipt }),
                });
                const second = yield* ownedFixture({ ...remote, module: contentAndPins });
                yield* second.applyAction({
                    id: "later",
                    name: "edit",
                    parameters: { note: "a", content: "later" },
                });
                let dispatched = 0;
                const migrated = yield* open(
                    {
                        ...second,
                        applyAction: (req) => {
                            dispatched++;
                            return second.applyAction(req);
                        },
                    },
                    contentAndPins
                );
                const latest = { id: "a", content: "later", pinned: false };
                yield* migrated.demand(all);
                yield* migrated.syncOnce;
                expect(yield* migrated.pending).toEqual([]);
                expect(dispatched).toBe(state === "sending" ? 1 : 0);
                expect(yield* migrated.confirmed.get("Note", "a")).toEqual(latest);
                expect((yield* readObjects(second, objectSubset("Note"))).rows[0]?.value).toEqual(latest);
            })
    );

it.effect("an interrupted non-idempotent submission requires explicit acknowledgement", () =>
    Effect.gen(function* () {
        const { open, tables, remote } = yield* setup();
        const entry = (yield* tables.get(actions, "offline"))!;
        yield* tables.put(actions, "offline", { ...entry, state: "sending", attempts: 1 });
        const second = yield* ownedFixture({ ...remote, module: contentAndPins });
        const migrated = yield* open(
            {
                ...second,
                supportsIdempotency: false,
                actionCapabilities: [],
                applyAction: () => Effect.die("Resent a possibly committed invocation"),
            },
            contentAndPins
        );
        yield* migrated.syncOnce;
        expect(yield* migrated.pending).toMatchObject([
            {
                state: "blocked",
                invocation: request,
                failureOutcome: "unknown",
                retryRequiresAcknowledgement: true,
            },
        ]);
    })
);

it.effect("retired requests cannot be retried by name or disappear on a second restart", () =>
    Effect.gen(function* () {
        const { open, remote } = yield* setup();
        const module = {
            ...contentAndPins,
            migrations: [{ ...contentAndPins.migrations![0]!, actions: { edit: false as const } }],
        };
        const second = yield* ownedFixture({ ...remote, module });
        yield* Effect.scoped(open(second, module));
        const migrated = yield* open(second, module);
        expect(yield* migrated.pending).toMatchObject([
            { state: "blocked", invocation: oldRequest, failure: "SchemaMismatch", prediction: "dropped" },
        ]);
        expect((yield* Effect.flip(migrated.retry("offline"))).kind).toBe("SchemaMismatch");
        expect((yield* migrated.loadSubset("Note"))[0]?.value.content).toBe("original");
        yield* migrated.edit("offline", request);
        yield* migrated.syncOnce;
        expect(yield* migrated.pending).toEqual([]);
        expect((yield* readObjects(second, objectSubset("Note"))).rows[0]?.value.content).toBe(
            "offline edit"
        );
    })
);

it.effect(
    "a failed cast or unknown history rolls back the position, previous rows, pin roots and queue",
    () =>
        Effect.gen(function* () {
            const { open, first, tables } = yield* setup();
            const integer = notes("3", "priority", Type.integer({}));
            const priority = Expression.cast({ target: "integer", expression: inputPath("body") });
            const module = {
                ...integer,
                migrations: [
                    {
                        id: "checked",
                        from: v1,
                        objects: {
                            Note: recordExpression({
                                id: inputPath("id"),
                                priority,
                                pinned: Expression.literal({ value: false }),
                            }),
                        },
                        actions: { edit: recordExpression({ note: inputPath("note"), priority }) },
                    },
                ],
            };
            const head = yield* tables.query(table("position"));
            const pins = yield* tables.query(table("pins"));
            const previous = yield* tables.query(actions);
            for (const target of [v2, module]) {
                expect((yield* Effect.flip(open(first, target))).kind).toBe("SchemaMismatch");
                expect(yield* tables.query(table("position"))).toEqual(head);
                expect(yield* tables.query(table("pins"))).toEqual(pins);
                expect(yield* tables.query(actions)).toEqual(previous);
            }
            const restored = yield* open(first);
            expect(yield* restored.confirmed.get("Note", "a")).toEqual(original);
            expect((yield* restored.loadSubset("Note"))[0]?.value.body).toBe("offline edit");
        })
);

const download = (field: string, name = "offline") => ({
    name,
    query: {
        select: [
            q.sub("notes", {
                from: { source: { objectType: "Note" }, binding: "n" },
                where: q.eq(q.field("n", field), q.literal("original")),
                select: [q.selectField(field, q.field("n", field))],
            }),
        ],
    },
});
it.effect("the public pin digest follows a rename across an offline restart, without orphaning roots", () =>
    Effect.gen(function* () {
        const remote = { namespace: "server", tables: yield* Memory.make() };
        const backend = yield* ownedFixture({ ...remote, module: v1 });
        yield* backend.applyAction(create);
        const tables = yield* Memory.make();
        const network = yield* makeNetworkConnectivity(true);
        const options = { namespace, tables, network, live: false };
        yield* Effect.scoped(
            Effect.gen(function* () {
                const replica = yield* managedReplica({
                    ...options,
                    ir: v1.ontology,
                    backend: { ...backend, networks: [INTERNET] },
                });
                yield* replica.demand.pins.update({ set: [download("body"), download("body", "shared")] });
                expect((yield* replica.demand.pins.list).every((p) => p.ready)).toBe(true);
            })
        );
        const second = yield* ownedFixture({ ...remote, module: contentAndPins });
        const reopen = managedReplica({
            ...options,
            backend: { ...second, networks: [INTERNET] },
            ir: v2.ontology,
            onDefinitionChange: { migrate: contentAndPins },
        });
        const next = download("content");
        yield* network.set(false);
        yield* Effect.scoped(
            Effect.gen(function* () {
                const replica = yield* reopen;
                const pins = yield* replica.demand.pins.list;
                expect(pins).toHaveLength(2);
                expect(pins.find((p) => p.name === next.name)).toMatchObject({
                    id: pinRecordKey(next),
                    definition: pinDefinitionKey(next),
                    query: next.query,
                    ready: false,
                });
                expect(yield* tables.keys(table("pins"))).toHaveLength(1);
            })
        );
        yield* network.set(true);
        const replica = yield* reopen;
        yield* replica.demand.pins.set(next);
        yield* replica.syncOnce;
        expect(yield* replica.demand.pins.list).toMatchObject([{ ready: true }, { ready: true }]);
        yield* replica.demand.pins.remove(pinRecordKey(next));
        expect(yield* tables.keys(table("pins"))).toHaveLength(1);
        yield* replica.demand.pins.remove(pinRecordKey(download("content", "shared")));
        expect(yield* tables.keys(table("pins"))).toHaveLength(0);
        expect(yield* replica.demand.pins.list).toEqual([]);
    })
);

it.effect("a saved predicate over a cast stays inspectable and unbound, even after a restart", () =>
    Effect.gen(function* () {
        const remote = { namespace: "server", tables: yield* Memory.make() };
        const tables = yield* Memory.make();
        const backend = yield* ownedFixture({ ...remote, module: v2 });
        const options = { namespace, tables, live: false };
        const before = download("content");
        yield* Effect.scoped(
            Effect.gen(function* () {
                const local = yield* managedReplica({ ...options, ir: v2.ontology, backend });
                yield* local.demand.pins.set(before);
            })
        );
        const priority = Expression.cast({ target: "integer", expression: inputPath("content") });
        const module = {
            ...notes("3", "priority", Type.integer({})),
            migrations: [
                {
                    id: "cast",
                    from: v2,
                    objects: {
                        Note: recordExpression({
                            id: inputPath("id"),
                            priority,
                            pinned: inputPath("pinned"),
                        }),
                    },
                },
            ],
        };
        const second = yield* ownedFixture({ ...remote, module });
        for (let restart = 0; restart < 2; restart++) {
            yield* Effect.scoped(
                Effect.gen(function* () {
                    const replica = yield* managedReplica({
                        ...options,
                        ir: module.ontology,
                        backend: second,
                        onDefinitionChange: { migrate: module },
                    });
                    yield* replica.syncOnce;
                    expect(yield* replica.demand.pins.list).toMatchObject([
                        { id: pinRecordKey(before), ready: false, error: { kind: "SchemaMismatch" } },
                    ]);
                    if (restart) yield* replica.demand.pins.remove(pinRecordKey(before));
                })
            );
        }
        expect(yield* tables.keys(table("query-pin"))).toEqual([]);
    })
);

it.effect("a child carries an accepted prediction across a release without replaying or resending it", () =>
    Effect.gen(function* () {
        const remote = { namespace: "authority", tables: yield* Memory.make() };
        const backend = yield* ownedFixture({ ...remote, module: v1 });
        yield* backend.applyAction(create);
        const parentTables = yield* Memory.make();
        const childTables = yield* Memory.make();
        const open = Effect.fnUntraced(function* (
            backend: OntologyBackendService,
            module: ReleaseManifest,
            after = false
        ) {
            const ir = module.ontology;
            const execute: ReplicaOptions["execute"] = (tx, request) =>
                executeAction({ ir, tx, request }).pipe(Effect.map((r) => r.parameters));
            const options = { ir, startSync: false, onDefinitionChange: { migrate: module }, execute };
            const parent = yield* makeReplica({
                ...options,
                tables: parentTables,
                namespace: "parent",
                backend,
            });
            yield* parent.demand(all);
            yield* parent.syncSubset(all);
            const source = replicaStateSource(parent);
            const child = yield* makeReplica({
                ...options,
                tables: childTables,
                namespace,
                source: after
                    ? { ...source, submit: () => Effect.die("Re-submitted accepted action") }
                    : source,
                execute: after ? () => Effect.die("Replayed inherited prediction") : execute,
            });
            yield* child.demand(all);
            yield* child.retainActions();
            return { parent, child };
        });
        yield* Effect.scoped(
            Effect.gen(function* () {
                const { parent, child } = yield* open(backend, v1);
                yield* child.syncOnce;
                yield* child.enqueue(oldRequest);
                yield* child.syncOnce;
                expect(yield* parent.pending).toMatchObject([{ invocation: oldRequest }]);
                expect(yield* child.pending).toHaveLength(0);
                expect(yield* childTables.get(actions, "offline")).toMatchObject({ includedInBase: true });
            })
        );
        const second = yield* ownedFixture({ ...remote, module: contentAndPins });
        const { parent, child } = yield* open(second, contentAndPins, true);
        expect((yield* child.loadSubset("Note"))[0]?.value.content).toBe("offline edit");
        expect((yield* child.confirmed.get("Note", "a"))?.content).toBe("original");
        yield* child.syncOnce;
        expect(yield* parent.pending).toMatchObject([{ invocation: request }]);
        yield* parent.syncOnce;
        yield* child.syncOnce;
        expect(yield* child.pending).toHaveLength(0);
        expect((yield* child.confirmed.get("Note", "a"))?.content).toBe("offline edit");
        expect(yield* childTables.keys(actions)).toEqual([]);
    })
);

it.effect(
    "object renames can form cycles, without truncating a full page or carrying over stale coverage",
    () =>
        Effect.gen(function* () {
            const shape = (swapped: boolean) => ({
                ...v1.ontology,
                actionTypes: [],
                objectTypes: ["Alpha", "Beta"].map((id, index) => ({
                    ...v1.ontology.objectTypes[0]!,
                    id,
                    name: swapped ? ["Beta", "Alpha"][index]! : id,
                })),
            });
            const from = { revision: "first", ontology: shape(false) };
            const module = { revision: "next", ontology: shape(true), migrations: [{ id: "swap", from }] };
            const remote = { namespace: "data", tables: yield* Memory.make() };
            const backend = yield* ownedFixture({ ...remote, module: from });
            const tables = yield* Memory.make();
            const options = { namespace, tables, startSync: false, execute: () => Effect.void };
            yield* backend.storage.transaction((tx) =>
                Effect.gen(function* () {
                    for (let i = 0; i < 257; i++) {
                        yield* tx.put("Alpha", { id: String(i), body: "alpha" });
                        if (i < 256) yield* tx.put("Beta", { id: String(i), body: "beta" });
                    }
                })
            );
            yield* Effect.scoped(
                Effect.gen(function* () {
                    const first = yield* makeReplica({ ...options, ir: from.ontology, backend });
                    for (const objectType of ["Alpha", "Beta"]) {
                        yield* first.demand({ objectType });
                        yield* first.syncSubset({ objectType });
                    }
                    yield* first.pin("Alpha", "256", true);
                })
            );
            const second = yield* ownedFixture({ ...remote, module });
            const replica = yield* makeReplica({
                ...options,
                ir: module.ontology,
                backend: second,
                onDefinitionChange: { migrate: module },
            });
            const alpha = yield* replica.loadSubset("Alpha"),
                beta = yield* replica.loadSubset("Beta");
            expect(alpha).toHaveLength(256);
            expect(beta).toHaveLength(257);
            expect(alpha.every((row) => row.value.body === "beta")).toBe(true);
            expect(beta.every((row) => row.value.body === "alpha")).toBe(true);
            expect(yield* replica.readCovered({ objectType: "Alpha" })).toBeUndefined();
            expect(yield* tables.keys(table("pins"))).toEqual([JSON.stringify(["Beta", "256"])]);
        })
);

for (const explicit of [true, false])
    it.effect(`an old custom mutator requires an explicit map (explicit = ${explicit})`, () =>
        Effect.gen(function* () {
            const { open, remote } = yield* setup(new Set(["edit"]));
            const module = explicit
                ? {
                      ...contentAndPins,
                      migrations: [
                          {
                              ...contentAndPins.migrations![0]!,
                              actions: {
                                  edit: recordExpression({
                                      note: inputPath("note"),
                                      content: inputPath("body"),
                                  }),
                              },
                          },
                      ],
                  }
                : contentAndPins;
            const backend = yield* ownedFixture({ ...remote, module });
            const replica = yield* open(backend, module);
            if (explicit)
                expect(yield* replica.pending).toMatchObject([{ invocation: request, state: "queued" }]);
            else
                expect(yield* replica.pending).toMatchObject([
                    { invocation: oldRequest, state: "blocked", failure: "SchemaMismatch" },
                ]);
        })
    );

it.effect("a new grant cannot inherit private offline data from the old definition", () =>
    Effect.gen(function* () {
        const { open, first, tables } = yield* setup();
        const module = {
            ...contentAndPins,
            ontology: { ...v2.ontology, policy: { objects: { select: [] } } },
        };
        const replica = yield* open(first, module);
        expect(yield* replica.confirmed.get("Note", "a")).toBeUndefined();
        expect(yield* tables.keys(table("pins"))).toEqual([]);
        expect((yield* replica.pending)[0]?.invocation.id).toBe("offline");
    })
);

const rowsTable = table<{ id: string; body?: string; content?: string; pinned?: boolean; message?: string }>(
    "base:Note"
);
const positionTable = table<{ progressKey?: string; after?: string; generation?: string }>("position");
const item = (n: number) => "id-" + String(n).padStart(4, "0");
const offlineRows = Effect.fnUntraced(function* () {
    const remote = { namespace: "release", tables: yield* Memory.make() };
    const tables = yield* Memory.make();
    const first = yield* ownedFixture({ ...remote, module: v1 });
    const inputs = Array.from({ length: 601 }, (_, i) => ({ id: item(i), body: "value" + i }));
    yield* first.storage.transaction((tx) => tx.append("Note", inputs));
    const open = (
        backend: OntologyBackendService,
        module: ReleaseManifest,
        store = tables,
        live = false,
        registered = true
    ) =>
        makeReplica({
            tables: store,
            namespace,
            backend,
            ir: module.ontology,
            startSync: live,
            onDefinitionChange: registered ? { migrate: module } : "error",
            execute: () => Effect.die("Unexpected action"),
        });
    yield* Effect.scoped(
        Effect.gen(function* () {
            const before = yield* open(first, v1);
            yield* before.demand(all);
            yield* before.syncSubset(all);
        })
    );
    const second = yield* ownedFixture({ ...remote, module: contentAndPins });
    return {
        remote,
        tables,
        open,
        second,
        count: tables
            .query(rowsTable)
            .pipe(Effect.map((rows) => rows.filter((r) => r.value.body !== undefined).length)),
        checkpoint: tables.get(positionTable, "rewrite"),
    };
});

it.effect(
    "a mixed cache is immediately queryable, rolls back a failed page and resumes without the deployment module",
    () =>
        Effect.gen(function* () {
            const { second, tables, open, count, checkpoint } = yield* offlineRows();
            let fail = false;
            const injected: TablesService = {
                ...tables,
                transaction: (body) =>
                    tables.transaction((tx) =>
                        body({
                            ...tx,
                            put: (table, key, value) =>
                                fail && table.name === positionTable.name && key === "rewrite"
                                    ? Effect.fail(transactionError("Backend", "Lost checkpoint."))
                                    : tx.put(table, key, value),
                        })
                    ),
            };
            yield* Effect.scoped(
                Effect.gen(function* () {
                    const current = yield* open(second, contentAndPins, injected);
                    expect(yield* count).toBe(601);
                    expect(yield* current.confirmed.get("Note", item(600))).toEqual({
                        id: item(600),
                        content: "value600",
                        pinned: false,
                    });
                    const scan = { where: eq(field("content"), "value400") };
                    yield* current.ensureIndex("Note", { name: "by-content", field: field("content") });
                    expect((yield* current.loadSubset("Note", scan)).map((row) => row.key)).toEqual([
                        item(400),
                    ]);
                    expect((yield* tables.get(positionTable, "head"))!.progressKey).toMatch(/^rewriting:/);
                    const start = yield* checkpoint;
                    expect(start?.after).toBeUndefined();
                    fail = true;
                    expect(Exit.isFailure(yield* Effect.exit(current.syncOnce))).toBe(true);
                    fail = false;
                    expect(yield* count).toBe(601);
                    expect(yield* checkpoint).toEqual(start);
                    yield* current.syncOnce;
                    expect(yield* count).toBe(345);
                    expect((yield* checkpoint)?.after).toBe(item(255));
                })
            );
            // Restart without passing the migration. Neither a changed row ahead
            // of the cursor nor a new row behind it may be converted as old data.
            const resumed = yield* open(second, contentAndPins, tables, false, false);
            const updated = { id: item(450), content: "edited", pinned: true };
            const inserted = { id: "aa", content: "inserted", pinned: true };
            yield* second.storage.transaction((tx) =>
                Effect.gen(function* () {
                    yield* tx.put("Note", updated);
                    yield* tx.put("Note", inserted);
                    yield* tx.delete("Note", item(599));
                })
            );
            for (const key of [updated.id, inserted.id, item(599)]) {
                const request = { objectType: "Note", query: { where: eq(field("id"), key) } };
                yield* resumed.demand(request);
                yield* resumed.syncSubset(request);
            }
            // The worker must finish within the original three pages, even if
            // the new release appends more than a page between passes.
            yield* tables.putMany(
                rowsTable,
                Array.from({ length: 512 }, (_, i) => ({
                    key: item(601 + i),
                    value: { id: item(601 + i), content: "appended", pinned: true },
                }))
            );
            expect(yield* resumed.confirmed.get("Note", item(600))).toMatchObject({ content: "value600" });
            yield* resumed.syncOnce;
            yield* resumed.syncOnce;
            expect(yield* count).toBe(0);
            expect(yield* checkpoint).toBeUndefined();
            expect((yield* tables.get(positionTable, "head"))!.progressKey).toMatch(/^progress:/);
            expect(yield* tables.get(rowsTable, updated.id)).toEqual(updated);
            expect(yield* tables.get(rowsTable, inserted.id)).toEqual(inserted);
            expect(yield* tables.get(rowsTable, item(599))).toBeUndefined();
            expect(yield* tables.get(rowsTable, item(600))).toMatchObject({
                content: "value600",
                pinned: false,
            });
        })
);

it.effect("a later release drains the prior rewrite before using its source codec", () =>
    Effect.gen(function* () {
        const { second, tables, open, count, remote, checkpoint } = yield* offlineRows();
        yield* Effect.scoped(
            Effect.gen(function* () {
                const current = yield* open(second, contentAndPins);
                yield* current.syncOnce;
            })
        );
        expect(yield* count).toBe(345);
        const third = {
            ...notes("3", "message"),
            migrations: [...contentAndPins.migrations, { id: "message", from: v2 }],
        };
        const backend = yield* ownedFixture({ ...remote, module: third });
        const current = yield* open(backend, third);
        expect(yield* count).toBe(0);
        expect(yield* current.confirmed.get("Note", item(0))).toMatchObject({
            message: "value0",
            pinned: false,
        });
        expect(yield* current.confirmed.get("Note", item(600))).toMatchObject({
            message: "value600",
            pinned: false,
        });
        expect(yield* tables.get(rowsTable, item(600))).toMatchObject({ content: "value600", pinned: false });
        for (let i = 0; i < 3; i++) yield* current.syncOnce;
        expect(yield* tables.get(rowsTable, item(600))).toEqual({
            id: item(600),
            message: "value600",
            pinned: false,
        });
        expect(yield* checkpoint).toBeUndefined();
    })
);

it.effect("a live owner finishes the local rewrite without waiting for network demand", () =>
    Effect.gen(function* () {
        const { second, tables, open, checkpoint, count } = yield* offlineRows();
        yield* open(second, contentAndPins, tables, true);
        for (let i = 0; i < 100 && (yield* checkpoint); i++) yield* Effect.yieldNow;
        expect(yield* checkpoint).toBeUndefined();
        expect(yield* count).toBe(0);
        expect(yield* tables.get(rowsTable, item(300))).toMatchObject({ content: "value300", pinned: false });
    })
);
