import { queryChanges, watchObjects } from "@party-stack/ontology-backend";
import { BackendError, makeOntologyBackend } from "@party-stack/ontology-backend";
import { objectDocument, liveQuery, materializeQuery } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { ownedFixture } from "@party-stack/ontology-backend/testing";
import { makeReplica } from "@party-stack/ontology-replica";
import { seedOntology } from "@party-stack/ontology-seed";
import { Type, Expression, type OntologyIR } from "@party-stack/ontology-spec";
import * as q from "@party-stack/ontology-spec/query/ir";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { MemoryRuntime, RuntimePartition } from "@party-stack/runtime";
import { Deferred, Effect, Exit, Fiber, PubSub, Scope, Stream } from "effect";
import { expect, test, vi } from "vite-plus/test";
import { projectOntologyBackend } from "./authorization.js";
import { policyWatches } from "./policyWatches.js";

const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    actionTypes: [],
    functions: [],
    context: {
        type: Type.struct({ fields: [{ name: "userId", displayName: "User", type: Type.string({}) }] }),
        partition: [["userId"]],
    },
    objectTypes: [
        {
            name: "Project",
            displayName: "Project",
            pluralDisplayName: "Projects",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "ID", type: Type.string({}) },
                { name: "owner", displayName: "Owner", type: Type.string({}) },
            ],
        },
        {
            name: "Form",
            displayName: "Form",
            pluralDisplayName: "Forms",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "ID", type: Type.string({}) },
                { name: "projectId", displayName: "Project", type: Type.string({}) },
            ],
        },
        {
            name: "Unused",
            displayName: "Unused",
            pluralDisplayName: "Unused",
            primaryKey: "id",
            properties: [{ name: "id", displayName: "ID", type: Type.string({}) }],
        },
    ],
    policy: {
        objects: {
            select: [
                q.sub("projects", {
                    from: { source: { objectType: "Project" }, binding: "p" },
                    where: q.eq(q.field("p", "owner"), q.context("userId")),
                    select: [
                        q.selectField("id", q.field("p", "id")),
                        q.sub("forms", {
                            from: { source: { objectType: "Form" }, binding: "f" },
                            where: q.eq(q.field("f", "projectId"), q.field("p", "id")),
                            select: [q.selectField("id", q.field("f", "id"))],
                        }),
                    ],
                }),
            ],
        },
    },
};

test("live results re-evaluate grants without forwarding the raw native stream", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const owned = yield* ownedFixture({
                    namespace: "live-policy",
                    ir,
                    tables: yield* Memory.make(),
                    mutators: {},
                });
                const owner = (name: string) =>
                    owned.storage.transaction((tx) => tx.put("Project", { id: "p", owner: name }));
                yield* owner("bob");
                yield* owned.storage.transaction((tx) => tx.put("Form", { id: "f", projectId: "p" }));
                const raw = vi.spyOn(owned, "liveQuery");
                const view = yield* projectOntologyBackend({
                    ir,
                    context: { userId: "alice" },
                    backend: owned,
                });
                const document = objectDocument(objectSubset("Form"));
                const pull = yield* Stream.toPull(
                    materializeQuery(liveQuery(view.backend, view.ir, document))
                );
                expect(yield* pull).toEqual([{ rows: [] }]);
                yield* owner("alice");
                expect(yield* pull).toEqual([{ rows: [{ value: { id: "f" } }] }]);
                yield* owner("bob");
                expect(yield* pull).toEqual([{ rows: [] }]);
                expect(raw).not.toHaveBeenCalled();
            })
        ).pipe(Effect.timeout("3 seconds"))
    );
});

test.each([false, true])(
    "projected selections follow grants on untouched rows (snapshot only %s)",
    async (snapshotOnly) => {
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const owned = yield* ownedFixture({
                        namespace: "policy-rows",
                        ir,
                        tables: yield* Memory.make(),
                        mutators: {},
                    });
                    const change = (owner: string) =>
                        owned.storage.transaction((tx) => tx.put("Project", { id: "p", owner }));
                    yield* change("bob");
                    yield* owned.storage.transaction((tx) => tx.put("Form", { id: "f", projectId: "p" }));
                    const { backend } = yield* projectOntologyBackend({
                        ir,
                        context: { userId: "alice" },
                        backend: owned,
                    });
                    const query = objectDocument(objectSubset("Form"));
                    const delivery = yield* backend.liveQuery!(query, {
                        delivery: { policy: { snapshotOnly } },
                    });
                    const pull = yield* Stream.toPull(delivery.frames);
                    const next = Effect.fnUntraced(function* () {
                        const [frame] = yield* pull;
                        expect(frame.end).toBe(true);
                        expect(frame.metadata?.cursor).toBeUndefined();
                        expect(frame.metadata?.retention).toBe("selection");
                        yield* delivery.acknowledge({ streamId: frame.streamId, sequence: frame.sequence });
                        return frame;
                    });
                    expect((yield* next()).changes).toEqual([]);
                    const visible = {
                        kind: "put",
                        record: { kind: "base", objectType: "Form", key: "f", value: { id: "f" } },
                    };
                    yield* change("alice");
                    expect((yield* next()).changes).toEqual([visible]);
                    yield* change("bob");
                    const revoked = yield* next();
                    expect(revoked.kind).toBe(snapshotOnly ? "snapshot" : "patch");
                    expect(revoked.changes).toEqual(
                        snapshotOnly
                            ? []
                            : [{ kind: "remove", ref: { kind: "base", objectType: "Form", key: "f" } }]
                    );
                    yield* change("alice");
                    expect((yield* next()).changes).toEqual([visible]);
                })
            ).pipe(Effect.timeout("3 seconds"))
        );
    }
);
test("a projected delivery fences other principals, policy changes and unacknowledged grants", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const owned = yield* ownedFixture({
                    namespace: "policy-resume",
                    ir,
                    tables: yield* Memory.make(),
                    mutators: {},
                });
                const change = (owner: string) =>
                    owned.storage.transaction((tx) => tx.put("Project", { id: "p", owner }));
                yield* change("alice");
                yield* owned.storage.transaction((tx) => tx.put("Form", { id: "f", projectId: "p" }));
                const bind = (userId: string, definition = ir) =>
                    projectOntologyBackend({ ir: definition, context: { userId }, backend: owned });
                const { backend } = yield* bind("alice");
                const bob = yield* bind("bob");
                const query = objectDocument(objectSubset("Form"));
                const open = yield* Scope.fork(yield* Effect.scope);
                const delivery = yield* Scope.provide(backend.liveQuery!(query, { delivery: {} }), open);
                const pull = yield* Scope.provide(Stream.toPull(delivery.frames), open);
                const [frame] = yield* pull;
                expect(frame.changes[0]?.kind).toBe("put");
                const position = { streamId: frame.streamId, sequence: frame.sequence };
                expect(
                    yield* Effect.result(bob.backend.acknowledgeDelivery!.committed!(position))
                ).toMatchObject({
                    _tag: "Failure",
                    failure: { kind: "HistoryExpired" },
                });
                expect(
                    yield* Effect.result(bob.backend.liveQuery!(query, { delivery: { resume: position } }))
                ).toMatchObject({
                    _tag: "Failure",
                    failure: { kind: "HistoryExpired" },
                });
                const tightened = structuredClone(ir);
                const root = tightened.policy!.objects.select[0]!;
                if (root.kind !== "sub") return yield* Effect.die("missing root");
                root.value.query.where = q.eq(q.field("p", "owner"), q.literal("nobody"));
                const rebound = yield* bind("alice", tightened);
                expect(
                    yield* Effect.result(rebound.backend.acknowledgeDelivery!.committed!(position))
                ).toMatchObject({
                    _tag: "Failure",
                    failure: { kind: "HistoryExpired" },
                });
                yield* Scope.close(open, Exit.void);
                yield* change("bob");
                // The prior stream can have a partial frame in flight. Its payload
                // must never be replayed after the row is no longer authorized.
                expect(
                    yield* Effect.result(
                        backend.liveQuery!(query, { delivery: { resume: { ...position, sequence: 0 } } })
                    )
                ).toMatchObject({ _tag: "Failure", failure: { kind: "HistoryExpired" } });
                const fresh = yield* backend.liveQuery!(query, { delivery: {} });
                const read = yield* Stream.toPull(fresh.frames);
                const [replacement] = yield* read;
                expect(replacement.changes).toEqual([]);
                expect(replacement.streamId).not.toEqual(position.streamId);
            })
        ).pipe(Effect.timeout("3 seconds"))
    );
});
test("projected changes resume after restart and journal compaction without leaking intermediate grants", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const tables = yield* Memory.make();
                const open = ownedFixture({
                    namespace: "policy-changes",
                    ir,
                    tables,
                    mutators: {},
                    history: { maxCommits: 1 },
                });
                const owned = yield* open;
                const project = (owner: string) =>
                    owned.storage.transaction((tx) => tx.put("Project", { id: "p", owner }));
                const form = (id: string) =>
                    owned.storage.transaction((tx) => tx.put("Form", { id, projectId: "p" }));
                yield* project("alice");
                yield* form("f");
                const bind = (userId: string, backend = owned, definition = ir) =>
                    projectOntologyBackend({ ir: definition, context: { userId }, backend }).pipe(
                        Effect.map((view) => view.backend.changes!)
                    );
                const alice = yield* bind("alice");
                const first = yield* alice.pull({});
                expect(first.commits).toEqual([
                    {
                        cursor: first.cursor,
                        changes: [
                            { kind: "put", objectType: "Project", key: "p", value: { id: "p" } },
                            { kind: "put", objectType: "Form", key: "f", value: { id: "f" } },
                        ],
                    },
                ]);
                expect(first.cursor).not.toContain(owned.sourceId);
                const requireHistory = yield* Effect.result(
                    queryChanges(alice, { select: [] }, { requireHistory: true }).pipe(Stream.runCollect)
                );
                expect(requireHistory).toMatchObject({
                    _tag: "Failure",
                    failure: { kind: "NotImplemented" },
                });
                const bob = yield* bind("bob");
                const cursor = first.cursor;
                expect(yield* Effect.result(bob.pull({ cursor }))).toMatchObject({
                    _tag: "Failure",
                    failure: { kind: "HistoryExpired" },
                });
                const tightened = structuredClone(ir);
                const root = tightened.policy!.objects.select[0]!;
                if (root.kind !== "sub") return yield* Effect.die("missing root");
                root.value.query.where = q.eq(q.field("p", "owner"), q.literal("nobody"));
                const restricted = yield* bind("alice", owned, tightened);
                expect(yield* Effect.result(restricted.pull({ cursor }))).toMatchObject({
                    _tag: "Failure",
                    failure: { kind: "HistoryExpired" },
                });

                yield* form("missed");
                yield* project("bob");
                yield* form("hidden");
                const restarted = yield* bind("alice", yield* open);
                const revoked = yield* restarted.pull({ cursor, limit: 1 });
                expect(revoked).toEqual({
                    cursor: revoked.cursor,
                    hasMore: false,
                    commits: [
                        {
                            cursor: revoked.cursor,
                            changes: [
                                { kind: "delete", objectType: "Project", key: "p" },
                                { kind: "delete", objectType: "Form", key: "f" },
                            ],
                        },
                    ],
                });
                expect(yield* restarted.pull({ cursor })).toEqual(revoked);
                yield* form("hidden-again");
                expect(yield* restarted.pull({ cursor: revoked.cursor })).toEqual({
                    cursor: revoked.cursor,
                    hasMore: false,
                    commits: [],
                });
                yield* project("alice");
                const grants = yield* restarted.pull({ cursor: revoked.cursor });
                expect(grants.commits[0]!.changes.map((c) => c.key)).toEqual([
                    "p",
                    "f",
                    "hidden",
                    "hidden-again",
                    "missed",
                ]);
                expect(yield* restarted.pull({ cursor: grants.cursor })).toEqual({
                    cursor: grants.cursor,
                    hasMore: false,
                    commits: [],
                });
            })
        )
    );
});

test.each([7, 42, 0xffffffff])(
    "skewed grants and skipped changes converge to a fresh policy result (seed %i)",
    async (seed) => {
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const data = seedOntology(ir, {
                        version: 1,
                        seed,
                        objects: {
                            Project: {
                                count: 30,
                                properties: { owner: { kind: "choice", values: ["alice", "bob"] } },
                            },
                            Form: {
                                count: 300,
                                properties: {
                                    projectId: {
                                        kind: "reference",
                                        target: "Project",
                                        hot: { count: 2, probability: 0.75 },
                                    },
                                },
                            },
                        },
                    });
                    const owners = new Map(
                        [...data.rows("Project")].map((row) => [String(row.id), String(row.owner)])
                    );
                    const assigned = new Map(
                        [...data.rows("Form")].map((row) => [String(row.id), String(row.projectId)])
                    );
                    const owned = yield* ownedFixture({
                        namespace: "grants-" + seed,
                        ir,
                        tables: yield* Memory.make(),
                        mutators: {},
                        history: { maxCommits: 2 },
                    });
                    yield* owned.storage.transaction((tx) =>
                        Effect.gen(function* () {
                            for (const type of ["Project", "Form"])
                                for (const row of data.rows(type)) yield* tx.put(type, row);
                        })
                    );
                    const { backend } = yield* projectOntologyBackend({
                        backend: owned,
                        ir,
                        context: { userId: "alice" },
                    });
                    const resident = new Set<string>();
                    let cursor: string | undefined;
                    const verify = Effect.gen(function* () {
                        const expected = new Set(
                            [...assigned]
                                .filter(([, project]) => owners.get(project) === "alice")
                                .map(([form]) => form)
                        );
                        const page = yield* backend.changes!.pull({ cursor });
                        cursor = page.cursor;
                        for (const commit of page.commits)
                            for (const change of commit.changes) {
                                if (change.objectType !== "Form") continue;
                                const id = String(change.key);
                                if (change.kind === "put") {
                                    expect(change.value).toEqual({ id });
                                    expect(expected.has(id)).toBe(true);
                                    resident.add(id);
                                } else expect(resident.delete(id)).toBe(true);
                            }
                        expect(resident).toEqual(expected);
                        expect(
                            new Set((yield* backend.query(objectSubset("Form"))).rows.map((row) => row.key))
                        ).toEqual(expected);
                    });
                    yield* verify;
                    for (const i of [0, 1, 23, 1, 0, 29]) {
                        const id = String(data.key("Project", i));
                        const owner = owners.get(id) === "alice" ? "bob" : "alice";
                        owners.set(id, owner);
                        yield* owned.storage.transaction((tx) => tx.put("Project", { id, owner }));
                        const form = String(data.key("Form", i * 3));
                        if (i !== 1) yield* verify;
                        assigned.set(form, id);
                        yield* owned.storage.transaction((tx) => tx.put("Form", { id: form, projectId: id }));
                        if (i !== 1) yield* verify;
                    }
                    yield* verify;
                })
            )
        );
    }
);

test("an intervening authorized read cannot be lost when the watch coalesces two grants", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const owned = yield* ownedFixture({
                    namespace: "coalesced",
                    ir,
                    tables: yield* Memory.make(),
                    mutators: {},
                });
                const project = (owner: string) =>
                    owned.storage.transaction((tx) => tx.put("Project", { id: "p", owner }));
                const { backend } = yield* projectOntologyBackend({
                    backend: owned,
                    ir,
                    context: { userId: "alice" },
                });
                const feed = backend.changes!;
                const hints = yield* feed.watch!;
                yield* project("alice");
                const middle = yield* feed.pull({});
                yield* project("bob");
                yield* hints.pipe(Stream.runHead);
                const now = yield* feed.pull({ cursor: middle.cursor });
                expect(now.commits[0]?.changes).toEqual([
                    { kind: "delete", objectType: "Project", key: "p" },
                ]);
            })
        ).pipe(Effect.timeout("3 seconds"))
    );
});

test("replicas evict revoked rows, including rows outside a replacement selection", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const owned = yield* ownedFixture({
                    namespace: "policy-cache",
                    ir,
                    tables: yield* Memory.make(),
                    mutators: {},
                });
                yield* owned.storage.transaction((tx) =>
                    Effect.gen(function* () {
                        for (const id of ["a", "b"]) {
                            yield* tx.put("Project", { id, owner: "alice" });
                            yield* tx.put("Form", { id, projectId: id });
                        }
                    })
                );
                const projected = yield* projectOntologyBackend({
                    backend: owned,
                    ir,
                    context: { userId: "alice" },
                });
                const replica = yield* makeReplica({
                    definition: { kind: "static", ir: projected.ir },
                    context: projected.context,
                    backend: projected.backend,
                    demand: { idleRetentionMs: 0 },
                });
                const first = yield* Scope.fork(yield* Effect.scope);
                yield* Scope.provide(replica.demand.acquire(objectSubset("Form")), first);
                expect(yield* replica.get("Form", "a")).toEqual({ id: "a" });
                yield* owned.storage.transaction((tx) => tx.put("Project", { id: "a", owner: "bob" }));
                const wait = (id: string, visible: boolean) =>
                    Effect.gen(function* () {
                        while (Boolean(yield* replica.get("Form", id)) !== visible) yield* Effect.sleep(2);
                    });
                yield* wait("a", false);
                expect(yield* replica.get("Form", "b")).toEqual({ id: "b" });
                yield* owned.storage.transaction((tx) => tx.put("Project", { id: "a", owner: "alice" }));
                yield* wait("a", true);
                yield* replica.demand.acquire({
                    from: { source: { objectType: "Form" }, binding: "f" },
                    where: q.eq(q.field("f", "id"), q.literal("b")),
                });
                yield* Scope.close(first, Exit.void);
                yield* wait("a", false);
                expect(yield* replica.get("Form", "b")).toEqual({ id: "b" });
            })
        ).pipe(
            Effect.provide(MemoryRuntime.layer),
            Effect.provideService(RuntimePartition, { owner: "alice", namespace: "restricted" }),
            Effect.timeout("5 seconds")
        )
    );
});
test("a projected Form watch notices Project access changes and releases all dependency watches", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const owned = yield* ownedFixture({
                    namespace: "policy-watches",
                    ir,
                    tables: yield* Memory.make(),
                    mutators: {},
                });
                yield* owned.storage.transaction((tx) =>
                    Effect.gen(function* () {
                        yield* tx.put("Project", { id: "p", owner: "alice" });
                        yield* tx.put("Form", { id: "f", projectId: "p" });
                    })
                );
                const projectChanges = yield* PubSub.sliding<void>(1);
                const formChanges = yield* PubSub.sliding<void>(1);
                const ready = yield* Deferred.make<void>();
                const changed = yield* Deferred.make<void>();
                let active = 0;
                const requested: string[] = [];
                const view = yield* projectOntologyBackend({
                    ir,
                    context: { userId: "alice" },
                    backend: {
                        ...owned,
                        changes: undefined,
                        liveQuery: undefined,
                        watch: watchObjects((subset) => {
                            const type = subset.from.source.objectType;
                            requested.push(type);
                            expect(subset).toEqual(objectSubset(type));
                            return Effect.gen(function* () {
                                const subscription = yield* PubSub.subscribe(
                                    type === "Project" ? projectChanges : formChanges
                                );
                                active++;
                                yield* Effect.addFinalizer(() =>
                                    Effect.sync(() => {
                                        active--;
                                    })
                                );
                                if (active === 2) yield* Deferred.succeed(ready, undefined);
                                return Stream.fromSubscription(subscription);
                            });
                        }),
                    },
                });
                const forms = objectSubset("Form");
                expect((yield* view.backend.query(forms)).rows.map((row) => row.key)).toEqual(["f"]);
                const reader = yield* Stream.unwrap(view.backend.watch!(objectDocument(forms))!).pipe(
                    Stream.scoped,
                    Stream.runForEach(() => Deferred.succeed(changed, undefined)),
                    Effect.forkScoped
                );
                yield* Deferred.await(ready).pipe(Effect.timeout("1 second"));
                expect(requested.sort((a, b) => a.localeCompare(b))).toEqual(["Form", "Project"]);
                yield* owned.storage.transaction((tx) => tx.put("Project", { id: "p", owner: "bob" }));
                // Only the policy ancestor changed; no Form event is sent.
                yield* PubSub.publish(projectChanges, undefined);
                yield* Deferred.await(changed).pipe(Effect.timeout("1 second"));
                expect((yield* view.backend.query(forms)).rows).toEqual([]);
                yield* Fiber.interrupt(reader);
                expect(active).toBe(0);
            })
        )
    );
});

test("projected watches follow only granting paths and never emit their private rows", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const policy = {
                    ...ir,
                    policy: {
                        objects: {
                            select: [
                                ...ir.policy!.objects.select,
                                q.sub("extra", {
                                    from: { source: { objectType: "Unused" }, binding: "extra" },
                                    select: [q.selectField("id", q.field("extra", "id"))],
                                }),
                            ],
                        },
                    },
                };
                const owned = yield* ownedFixture({
                    namespace: "narrow-policy",
                    ir: policy,
                    tables: yield* Memory.make(),
                    mutators: {},
                });
                const watched: string[] = [];
                const projected = yield* projectOntologyBackend({
                    ir: policy,
                    context: { userId: "alice" },
                    backend: {
                        ...owned,
                        changes: undefined,
                        watch: watchObjects((subset) => {
                            const name = subset.from.source.objectType;
                            watched.push(name);
                            return Effect.succeed(
                                name === "Project"
                                    ? Stream.make({
                                          changes: [
                                              {
                                                  kind: "put" as const,
                                                  key: "other",
                                                  value: { owner: "private" },
                                              },
                                          ],
                                      })
                                    : Stream.never
                            );
                        }),
                    },
                });
                const updates = yield* projected.backend.watch!(objectDocument(objectSubset("Form")))!;
                expect(watched.sort()).toEqual(["Form", "Project"]);
                expect(yield* Stream.runHead(updates)).toMatchObject({ _tag: "Some", value: undefined });
            })
        )
    );
});
test("a global journal hint is sufficient and missing dependency watches use provider polling", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const owned = yield* ownedFixture({
                    namespace: "policy-watch-fallback",
                    ir,
                    tables: yield* Memory.make(),
                    mutators: {},
                });
                const specific = vi.fn(() => Effect.succeed(Stream.never));
                const all = Effect.succeed(Stream.never);
                const global = policyWatches(
                    { ...owned, watch: watchObjects(specific), changes: { ...owned.changes!, watch: all } },
                    ir
                );
                expect(global.watch(objectSubset("Form"))).toBe(all);
                expect(specific).not.toHaveBeenCalled();
                const partial = policyWatches(
                    {
                        ...owned,
                        changes: undefined,
                        watch: watchObjects((subset) =>
                            subset.from.source.objectType === "Form"
                                ? Effect.succeed(Stream.never)
                                : undefined
                        ),
                        refresh: (subset) => ({
                            pollIntervalMs: subset.from.source.objectType === "Project" ? 60_000 : false,
                        }),
                    },
                    ir
                );
                expect(partial.watch(objectSubset("Form"))).toBeUndefined();
                expect(partial.refresh(objectSubset("Form"))).toEqual({ pollIntervalMs: 60_000 });
            })
        )
    );
});

test("lookup predicates conservatively watch all local target types", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const owned = yield* ownedFixture({
                    namespace: "policy-watch-lookup",
                    ir,
                    tables: yield* Memory.make(),
                    mutators: {},
                });
                const definition: OntologyIR = {
                    ...ir,
                    context: {
                        type: Type.struct({
                            fields: [
                                { name: "userId", displayName: "User", type: Type.string({}) },
                                {
                                    name: "project",
                                    displayName: "Project",
                                    type: Type.objectReference({ objectType: "Project" }),
                                },
                            ],
                        }),
                    },
                    policy: {
                        objects: {
                            select: [
                                q.sub("forms", {
                                    from: { source: { objectType: "Form" }, binding: "f" },
                                    where: q.eq(
                                        Expression.getAt({
                                            source: q.lookup(q.context("project")),
                                            path: ["owner"],
                                        }),
                                        q.context("userId")
                                    ),
                                    select: [q.selectField("id", q.field("f", "id"))],
                                }),
                            ],
                        },
                    },
                };
                expect(q.validatePolicy(definition)).toEqual([]);
                const watched: string[] = [];
                policyWatches(
                    {
                        ...owned,
                        changes: undefined,
                        watch: watchObjects((subset) => {
                            watched.push(subset.from.source.objectType);
                            return Effect.succeed(Stream.never);
                        }),
                    },
                    definition
                ).watch(objectSubset("Form"));
                expect(watched.sort((a, b) => a.localeCompare(b))).toEqual(["Form", "Project", "Unused"]);
            })
        )
    );
});

test("related expression dependencies include both ends of the referenced link", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const owned = yield* ownedFixture({
                    namespace: "policy-watch-related",
                    ir,
                    tables: yield* Memory.make(),
                    mutators: {},
                });
                const definition: OntologyIR = {
                    ...ir,
                    linkTypes: [
                        {
                            id: "formProject",
                            source: { objectType: "Form", name: "forms", displayName: "Forms" },
                            target: { objectType: "Project", name: "project", displayName: "Project" },
                            foreignKey: "projectId",
                            cardinality: "many",
                        },
                    ],
                    policy: {
                        objects: {
                            select: [
                                q.sub("forms", {
                                    from: { source: { objectType: "Form" }, binding: "f" },
                                    where: q.eq(
                                        Expression.getAt({
                                            source: Expression.related({
                                                source: q.local("f"),
                                                link: "project",
                                            }),
                                            path: ["owner"],
                                        }),
                                        q.context("userId")
                                    ),
                                    select: [q.selectField("id", q.field("f", "id"))],
                                }),
                            ],
                        },
                    },
                };
                expect(q.validatePolicy(definition)).toEqual([]);
                const watched: string[] = [];
                policyWatches(
                    {
                        ...owned,
                        changes: undefined,
                        watch: watchObjects((subset) => {
                            watched.push(subset.from.source.objectType);
                            return Effect.succeed(Stream.never);
                        }),
                    },
                    definition
                ).watch(objectSubset("Form"));
                expect(watched.sort((a, b) => a.localeCompare(b))).toEqual(["Form", "Project"]);
            })
        )
    );
});

test("policy watch readiness waits for every dependency and preserves early dependency notifications", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const owned = yield* ownedFixture({
                    namespace: "policy-all-ready",
                    ir,
                    tables: yield* Memory.make(),
                    mutators: {},
                });
                const changes = yield* PubSub.unbounded<void>();
                const projectRegistered = yield* Deferred.make<void>();
                const formRegistered = yield* Deferred.make<void>();
                const releaseProject = yield* Deferred.make<void>();
                let active = 0;
                const acquisition = policyWatches(
                    {
                        ...owned,
                        changes: undefined,
                        watch: watchObjects((subset) =>
                            Effect.gen(function* () {
                                const subscription = yield* PubSub.subscribe(changes);
                                active++;
                                yield* Effect.addFinalizer(() =>
                                    Effect.sync(() => {
                                        active--;
                                    })
                                );
                                if (subset.from.source.objectType === "Project") {
                                    yield* Deferred.succeed(projectRegistered, undefined);
                                    yield* Deferred.await(releaseProject);
                                } else yield* Deferred.succeed(formRegistered, undefined);
                                return Stream.fromSubscription(subscription);
                            })
                        ),
                    },
                    ir
                ).watch(objectSubset("Form"))!;
                const scope = yield* Scope.fork(yield* Effect.scope);
                const opening = yield* Scope.provide(acquisition, scope).pipe(Effect.forkScoped);
                yield* Deferred.await(projectRegistered);
                yield* Deferred.await(formRegistered);
                yield* PubSub.publish(changes, undefined);
                // One dependency's first event cannot stand in for all subscriptions.
                expect(opening.pollUnsafe()).toBeUndefined();
                yield* Deferred.succeed(releaseProject, undefined);
                const stream = yield* Fiber.join(opening);
                expect(active).toBe(2);
                expect(yield* Stream.runCollect(stream.pipe(Stream.take(2)))).toEqual([undefined, undefined]);
                yield* Scope.close(scope, Exit.void);
                expect(active).toBe(0);
            })
        )
    );
});

test("cancelling policy acquisition releases dependencies which became ready first", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const owned = yield* ownedFixture({
                    namespace: "policy-cancel-ready",
                    ir,
                    tables: yield* Memory.make(),
                    mutators: {},
                });
                const projectRegistered = yield* Deferred.make<void>();
                const formRegistered = yield* Deferred.make<void>();
                let active = 0;
                const acquisition = policyWatches(
                    {
                        ...owned,
                        changes: undefined,
                        watch: watchObjects((subset) =>
                            Effect.gen(function* () {
                                active++;
                                yield* Effect.addFinalizer(() =>
                                    Effect.sync(() => {
                                        active--;
                                    })
                                );
                                if (subset.from.source.objectType === "Project") {
                                    yield* Deferred.succeed(projectRegistered, undefined);
                                    return yield* Effect.never;
                                }
                                yield* Deferred.succeed(formRegistered, undefined);
                                return Stream.never;
                            })
                        ),
                    },
                    ir
                ).watch(objectSubset("Form"))!;
                const opening = yield* Effect.scoped(acquisition).pipe(Effect.forkScoped);
                yield* Deferred.await(projectRegistered);
                yield* Deferred.await(formRegistered);
                expect(active).toBe(2);
                yield* Fiber.interrupt(opening);
                expect(active).toBe(0);
            })
        )
    );
});

test("a projected watch validates its initial read only after every policy dependency is subscribed", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const owned = yield* ownedFixture({
                    namespace: "policy-read-after-ready",
                    ir,
                    tables: yield* Memory.make(),
                    mutators: {},
                });
                const fastRegistered = yield* Deferred.make<void>();
                const slowRegistered = yield* Deferred.make<void>();
                const release = yield* Deferred.make<void>();
                const updates = yield* PubSub.unbounded<void>();
                const ready = new Set<string>();
                let reads = 0;
                const backend = makeOntologyBackend({
                    ir,
                    name: "policy-read-after-ready",
                    sourceId: owned.sourceId,
                    supportsIdempotency: false,
                    applyAction: owned.applyAction,
                    executeFunction: owned.executeFunction,
                    scan: (subset) =>
                        Effect.gen(function* () {
                            expect([...ready].sort()).toEqual(["Form", "Project"]);
                            reads++;
                            return yield* owned.query(subset);
                        }),
                    watch: watchObjects((subset) =>
                        Effect.gen(function* () {
                            const type = subset.from.source.objectType;
                            const subscription = yield* PubSub.subscribe(updates);
                            if (type === "Project") {
                                yield* Deferred.succeed(slowRegistered, undefined);
                                yield* Deferred.await(release);
                            } else yield* Deferred.succeed(fastRegistered, undefined);
                            ready.add(type);
                            return Stream.fromSubscription(subscription);
                        })
                    ),
                });
                const projected = yield* projectOntologyBackend({
                    ir,
                    backend,
                    context: { userId: "alice" },
                });
                const opening = yield* projected.backend.watch!(objectDocument(objectSubset("Form")))!.pipe(
                    Effect.forkScoped
                );
                yield* Deferred.await(fastRegistered);
                yield* Deferred.await(slowRegistered);
                expect(reads).toBe(0);
                yield* PubSub.publish(updates, undefined);
                yield* Deferred.succeed(release, undefined);
                const stream = yield* Fiber.join(opening);
                expect(reads).toBeGreaterThan(0);
                expect(yield* Stream.runCollect(stream.pipe(Stream.take(2)))).toEqual([undefined, undefined]);
            })
        )
    );
});

test.each(["dependency", "preflight"] as const)(
    "a failed projected watch %s releases partial leases before retrying in the same caller scope",
    async (phase) => {
        let active = 0;
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const owned = yield* ownedFixture({
                        namespace: `policy-failed-${phase}`,
                        ir,
                        tables: yield* Memory.make(),
                        mutators: {},
                    });
                    yield* owned.storage.transaction((tx) =>
                        Effect.gen(function* () {
                            yield* tx.put("Project", { id: "p", owner: "alice" });
                            yield* tx.put("Form", { id: "f", projectId: "p" });
                        })
                    );
                    const updates = yield* PubSub.unbounded<void>();
                    const formReady = yield* Deferred.make<void>();
                    let failing = true;
                    let preflightReads = 0;
                    const backend = makeOntologyBackend({
                        ir,
                        name: "failed-policy-acquisition",
                        sourceId: owned.sourceId,
                        supportsIdempotency: false,
                        applyAction: owned.applyAction,
                        executeFunction: owned.executeFunction,
                        scan: (subset) =>
                            Effect.gen(function* () {
                                preflightReads++;
                                expect(active).toBe(2);
                                if (failing && phase === "preflight")
                                    return yield* new BackendError({
                                        operation: "policy.preflight",
                                        kind: "Forbidden",
                                        retryable: false,
                                        message: "Private provider failure",
                                    });
                                return yield* owned.query(subset);
                            }),
                        watch: watchObjects((subset) =>
                            Effect.gen(function* () {
                                const subscription = yield* PubSub.subscribe(updates);
                                active++;
                                yield* Effect.addFinalizer(() =>
                                    Effect.sync(() => {
                                        active--;
                                    })
                                );
                                if (subset.from.source.objectType === "Form")
                                    yield* Deferred.succeed(formReady, undefined);
                                else {
                                    yield* Deferred.await(formReady);
                                    if (failing && phase === "dependency")
                                        return yield* new BackendError({
                                            operation: "policy.subscribe",
                                            kind: "Unavailable",
                                            retryable: true,
                                            message: "Dependency unavailable",
                                        });
                                }
                                return Stream.fromSubscription(subscription);
                            })
                        ),
                    });
                    const projected = yield* projectOntologyBackend({
                        ir,
                        backend,
                        context: { userId: "alice" },
                    });
                    const attempt = projected.backend.watch!(objectDocument(objectSubset("Form")))!;
                    const result = yield* Effect.result(attempt);
                    expect(result).toMatchObject({
                        _tag: "Failure",
                        failure: { kind: phase === "dependency" ? "Unavailable" : "NotFound" },
                    });
                    // The outer scope remains open. Failure must close only this attempt,
                    // rather than retain its subscriptions until the entire caller exits.
                    expect(active).toBe(0);
                    expect(preflightReads > 0).toBe(phase === "preflight");
                    failing = false;
                    const stream = yield* attempt;
                    expect(active).toBe(2);
                    yield* PubSub.publish(updates, undefined);
                    expect(yield* Stream.runCollect(stream.pipe(Stream.take(2)))).toEqual([
                        undefined,
                        undefined,
                    ]);
                    expect(active).toBe(2);
                })
            )
        );
        expect(active).toBe(0);
    }
);
