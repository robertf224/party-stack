import { it } from "@effect/vitest";
import { objectExecutor, readObjects, queryData, makeOntologyBackend } from "@party-stack/ontology-backend";
import { objectDocument } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import {
    adapter,
    implementOntology as makeImplementation,
    owned,
    memory as volatileStorage,
    isolated,
    exportedOntology,
    provide,
    schema as s,
} from "@party-stack/ontology-spec";
import { user, field, eq, selectField, sub, literal } from "@party-stack/ontology-spec/query/ir";
import { build, generateMigration } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Runtime, Platform } from "@party-stack/runtime";
import { Effect, Layer, Stream, Fiber, Scope, Exit, Deferred } from "effect";
import { expect } from "vite-plus/test";
import { makeAdmission } from "./admission.js";
import { functionProvider, adapterProvider } from "./index.js";
import { makeHost, makeDeployments } from "./index.js";

const principal = { tenant: "a", user: "alice" };
const notes = s.ontology({
    id: "notes",
    user: s.string(),
    context: { type: s.struct({ tenant: s.string() }) },
    objectTypes: {
        Note: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), title: s.string(), owner: s.string(), internal: s.string() },
        }),
    },
    actionTypes: ({ createObject }) => ({
        post: s.actionType({
            parameters: { id: s.string(), title: s.string(), owner: s.string() },
            program: ({ id, title, owner }) => [
                createObject("Note", { id, title, owner, internal: "private payload" }),
            ],
        }),
        destroy: s.actionType({ parameters: {} }),
    }),
    policy: {
        objects: {
            select: [
                sub("all", {
                    from: { source: { objectType: "Note" }, binding: "n" },
                    where: eq(field("n", "owner"), user()),
                    select: ["id", "title", "owner", "internal"].map((name) =>
                        selectField(name, field("n", name))
                    ),
                }),
            ],
        },
        actions: [
            {
                actionType: "post",
                check: literal(true),
                bind: [{ parameter: "owner", expression: user() }],
            },
            { actionType: "destroy", check: literal(true) },
        ],
    },
});
const exports = { objectTypes: { Note: ["id", "title"] }, actionTypes: ["post"] } as const;
const module = makeImplementation(notes, { exports });
const api = exportedOntology(notes, exports);
const graph = build(module);
const request = { id: "same", name: "post", parameters: { id: "1", title: "first" } };
const rows = objectSubset("Note");
const memory = Platform.layer(MemoryRuntime.layer);

it.live(
    "keeps private fields and bound inputs out of the definition, queries, change feed and live frames",
    () =>
        Effect.gen(function* () {
            const host = yield* makeHost();
            const session = yield* Scope.fork(yield* Effect.scope);
            yield* host.deploy("writing", graph);
            expect(yield* Effect.isFailure(host.bind("writing", notes))).toBe(true);
            const binding = yield* host.bind("writing", api);
            const alice = yield* Scope.provide(binding.get(principal), session);
            expect(alice.ir.objectTypes[0]!.properties.map((p) => p.name)).toEqual(["id", "title"]);
            expect(alice.ir.actionTypes.map((a) => a.name)).toEqual(["post"]);
            expect(alice.ir.actionTypes[0]!.parameters.map((p) => p.name)).toEqual(["id", "title"]);
            expect(JSON.stringify(alice.ir)).not.toMatch(/private payload|internal|destroy/);
            expect(Reflect.set(alice.context, "user", "other")).toBe(false);
            expect(Reflect.set(alice.ir.objectTypes[0]!.properties[1]!, "name", "internal")).toBe(false);
            expect(alice.backend).not.toHaveProperty("storage");
            expect(alice.backend.speculative).toBeUndefined();
            expect(yield* Effect.isFailure(alice.backend.applyAction({ ...request, name: "destroy" }))).toBe(
                true
            );
            expect((yield* alice.backend.applyAction(request)).outcome).toBe("committed");
            const row = { id: "1", title: "first" };
            expect((yield* readObjects(alice.backend, rows)).rows).toEqual([{ key: "1", value: row }]);
            const selection = objectDocument(rows);
            const snapshot = yield* queryData(alice.backend, selection);
            expect(JSON.stringify(snapshot)).not.toContain("private payload");
            const changes = yield* alice.backend.changes!.pull({});
            expect(JSON.stringify(changes)).toContain("first");
            expect(JSON.stringify(changes)).not.toMatch(/private payload|internal|alice/);
            const stream = yield* alice.backend.liveQuery!(selection, { delivery: {} });
            const frame = yield* Stream.runHead(stream.frames).pipe(Effect.timeout("3 seconds"));
            expect(JSON.stringify(frame)).toContain("first");
            expect(JSON.stringify(frame)).not.toMatch(/private payload|internal/);
            const bob = yield* binding.get({ ...principal, user: "bob" });
            expect((yield* readObjects(bob.backend, rows)).rows).toEqual([]);
            // Two newly connected clients can both submit operation "same".
            // Sharing a tenant never shares a caller's idempotency key.
            const post = { ...request, parameters: { id: "2", title: "second" } };
            yield* bob.backend.applyAction(post);
            yield* bob.backend.applyAction(post);
            expect(yield* Effect.isFailure(alice.backend.applyAction(post))).toBe(true);
            expect((yield* readObjects(alice.backend, rows)).rows).toEqual([{ key: "1", value: row }]);
            expect(
                yield* Effect.isFailure(
                    queryData(bob.backend, {
                        select: [
                            sub("data", {
                                from: { source: { objectType: "Note" }, binding: "n" },
                                select: [selectField("x", field("n", "internal"))],
                            }),
                        ],
                    })
                )
            ).toBe(true);
            yield* Scope.close(session, Exit.void);
            expect(yield* Effect.isFailure(alice.backend.changes!.pull({}))).toBe(true);
            expect(yield* Effect.isFailure(readObjects(alice.backend, rows))).toBe(true);
            expect((yield* readObjects(bob.backend, rows)).rows).toEqual([
                { key: "2", value: post.parameters },
            ]);
        }).pipe(Effect.scoped, Effect.provide(memory))
);

it.effect(
    "validates the caller before activation, shares concurrent opens, isolates storage and scopes",
    () =>
        Effect.gen(function* () {
            let opens = 0;
            const tracked = Platform.layer(
                Layer.effect(
                    Runtime,
                    MemoryRuntime.make().pipe(
                        Effect.tap(() =>
                            Effect.sync(() => {
                                opens++;
                            })
                        )
                    )
                )
            );
            yield* Effect.gen(function* () {
                const host = yield* makeHost();
                const scoped = {
                    ...notes,
                    user: s.string().ir,
                    context: { type: s.struct({ tenant: s.string(), document: s.string() }).ir },
                };
                const release = build({ ...module, ontology: scoped });
                yield* host.deploy("editing", release);
                const binding = yield* host.bind("editing", exportedOntology(scoped, exports));
                expect(opens).toBe(1);
                expect(yield* Effect.isFailure(binding.get(principal))).toBe(true);
                expect(yield* Effect.isFailure(binding.get({ ...principal, document: 42 }))).toBe(true);
                expect(opens).toBe(1);
                const alpha = { ...principal, document: "one" };
                const all = yield* Effect.all(
                    Array.from({ length: 12 }, () => binding.get(alpha)),
                    { concurrency: "unbounded" }
                );
                expect(opens).toBe(2);
                yield* all[0]!.backend.applyAction(request);
                expect((yield* readObjects(all[11]!.backend, rows)).rows).toHaveLength(1);
                const same = yield* binding.get({ ...alpha, document: "two", tenant: "b" });
                expect(same.backend.sourceId).toBe(all[0]!.backend.sourceId);
                expect(opens).toBe(2);
                const separate = Effect.fnUntraced(function* (name: string) {
                    yield* host.deploy(name, release);
                    return yield* (yield* host.bind(name, exportedOntology(scoped, exports))).get(alpha);
                });
                const otherDoc = yield* separate("editing-2");
                const otherTenant = yield* separate("another-tenant");
                expect((yield* readObjects(otherDoc.backend, rows)).rows).toEqual([]);
                expect((yield* readObjects(otherTenant.backend, rows)).rows).toEqual([]);
                expect(otherTenant.backend.sourceId).not.toBe(all[0]!.backend.sourceId);
                const closed = yield* Effect.scoped(binding.get(alpha));
                expect(yield* Effect.isFailure(readObjects(closed.backend, rows))).toBe(true);
                expect(opens).toBe(4);
            }).pipe(Effect.scoped, Effect.provide(tracked));
        })
);

it.effect("rolls compatible updates through a stable binding, rejects stale operations and key changes", () =>
    Effect.gen(function* () {
        const host = yield* makeHost();
        const digest = yield* host.publish(graph);
        expect(yield* Effect.isFailure(host.bind("writing", api))).toBe(true);
        const first = yield* host.deploy("writing", digest, { expected: null });
        expect(first).toMatchObject({ changed: true, generation: 1 });
        expect((yield* host.deploy("writing", digest)).changed).toBe(false);
        const binding = yield* host.bind("writing", api);
        const old = yield* binding.get(principal);
        yield* old.backend.applyAction(request);
        expect(
            yield* Effect.isFailure(
                host.deploy("writing", build(owned(module, { storage: volatileStorage() })))
            )
        ).toBe(true);
        const ontology = { ...notes, description: "updated" };
        expect(yield* Effect.isFailure(host.plan("writing", build({ ...module, ontology })))).toBe(true);
        expect(yield* Effect.isFailure(host.deploy("writing", build({ ...module, ontology })))).toBe(true);
        expect((yield* readObjects(old.backend, rows)).rows).toHaveLength(1);
        const next = build({ ...module, ontology, migrations: [generateMigration(notes, ontology)] });
        expect(yield* Effect.isFailure(host.deploy("writing", next, { expected: 42 }))).toBe(true);
        const reviewed = yield* host.plan("writing", next);
        expect(reviewed.nodes[0]).toMatchObject({ change: "update", ontology: "notes" });
        expect(reviewed.expected).toBe(first.generation);
        const receipt = yield* host.deploy(reviewed);
        expect(receipt.generation).toBe(2);
        expect(yield* Effect.isFailure(old.backend.applyAction({ ...request, id: "obsolete" }))).toBe(true);
        const current = yield* binding.get(principal);
        expect(current.ir.description).toBe("updated");
        expect((yield* readObjects(current.backend, rows)).rows).toHaveLength(1);
        expect(yield* Effect.isFailure(readObjects(old.backend, rows))).toBe(true);
    }).pipe(Effect.provide(memory))
);

it.effect("an admitted writer takes precedence over newly arriving readers", () =>
    Effect.gen(function* () {
        const lock = yield* makeAdmission();
        const release = yield* Deferred.make<void>();
        const entered = yield* Deferred.make<void>();
        const order: string[] = [];
        const active = yield* Effect.forkScoped(
            lock.read(
                Deferred.succeed(entered, undefined).pipe(
                    Effect.andThen(Deferred.await(release)),
                    Effect.andThen(
                        Effect.sync(() => {
                            order.push("drain");
                        })
                    )
                )
            )
        );
        yield* Deferred.await(entered);
        // Run to the first suspension. The old read keeps the writer waiting
        // and that writer in turn must stop each new independent reader.
        const writer = yield* Effect.forkScoped(
            lock.write(
                Effect.sync(() => {
                    order.push("writer");
                })
            ),
            { startImmediately: true }
        );
        const readers = yield* Effect.forEach([1, 2, 3], () =>
            Effect.forkScoped(
                lock.read(
                    Effect.sync(() => {
                        order.push("reader");
                    })
                ),
                { startImmediately: true }
            )
        );
        // An already admitted read may need a dependent read to finish.
        yield* lock.read(
            Effect.sync(() => {
                order.push("dependency");
            }),
            true
        );
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(active);
        yield* Fiber.join(writer);
        yield* Effect.forEach(readers, Fiber.join);
        expect(order).toEqual(["dependency", "drain", "writer", "reader", "reader", "reader"]);
    })
);
it.effect("deployment drains in-flight reads and cuts over under uninterrupted new demand", () =>
    Effect.gen(function* () {
        let busy = false;
        let active = 0;
        const readersReady = yield* Deferred.make<void>();
        const releaseReaders = yield* Deferred.make<void>();
        const platform = yield* Platform;
        const store = yield* platform.acquire({ owner: "test", namespace: "deployment" });
        const catalog = makeDeployments(store.tables);
        const host = yield* makeHost({
            deployments: {
                ...catalog,
                current: (name) =>
                    catalog.current(name).pipe(
                        Effect.tap((head) =>
                            Effect.gen(function* () {
                                if (!busy || head.generation !== 1) return;
                                if (++active === 3) yield* Deferred.succeed(readersReady, undefined);
                                yield* Deferred.await(releaseReaders);
                            })
                        )
                    ),
            },
        });
        yield* host.deploy("notes", graph);
        const binding = yield* host.bind("notes", api);
        const old = yield* binding.get(principal);
        const ontology = { ...notes, description: "new" };
        const release = yield* host.publish(
            build({ ...module, ontology, migrations: [generateMigration(notes, ontology)] })
        );
        busy = true;
        const streams = yield* Effect.forEach([1, 2, 3], () =>
            Effect.forkScoped(
                Effect.gen(function* () {
                    const read = Effect.scoped(binding.get(principal));
                    expect((yield* read).ir.description).toBe(notes.description);
                    while ((yield* read).ir.description !== "new") yield* Effect.yieldNow;
                })
            )
        );
        yield* Deferred.await(readersReady);
        const rollout = yield* Effect.forkScoped(host.deploy("notes", release, { expected: 1 }), {
            startImmediately: true,
        });
        expect(rollout.pollUnsafe()).toBeUndefined();
        yield* Deferred.succeed(releaseReaders, undefined);
        expect((yield* Fiber.join(rollout)).generation).toBe(2);
        yield* Effect.forEach(streams, Fiber.join);
        expect(yield* Effect.isFailure(readObjects(old.backend, rows))).toBe(true);
    }).pipe(Effect.provide(memory))
);

it.effect("the same authority rechecks function access per principal and snapshots the caller", () =>
    Effect.gen(function* () {
        const ontology = s.ontology({
            id: "team",
            user: s.string(),
            context: { type: s.struct({ tenant: s.string() }) },
            functions: { report: s.functionSignature({ parameters: {}, returnType: s.string() }) },
            policy: {
                objects: { select: [] },
                functions: [{ function: "report", check: eq(user(), literal("alice")) }],
            },
        });
        const graph = build(
            makeImplementation(ontology, {
                functions: { report: { external: "report", version: "1" } },
            })
        );
        let calls = 0;
        const host = yield* makeHost({
            providers: [
                functionProvider("report", {
                    version: "1",
                    run: () =>
                        Effect.sync(() => {
                            calls++;
                            return "private";
                        }),
                }),
            ],
        });
        yield* host.deploy("team", graph);
        const team = yield* host.bind("team", ontology);
        const caller = { ...principal };
        const first = yield* team.get(caller);
        caller.user = "bob";
        const second = yield* team.get(caller);
        expect(first.context.user).toBe("alice");
        expect(first.ir.functions.map((f) => f.name)).toEqual(["report"]);
        expect(second.ir.functions).toEqual([]);
        expect(yield* Effect.isFailure(second.backend.executeFunction("report", {}))).toBe(true);
        expect(yield* first.backend.executeFunction("report", {})).toBe("private");
        expect(calls).toBe(1);
        const unexpected = { ...principal, extra: true };
        expect(yield* Effect.isFailure(team.get(unexpected))).toBe(true);
    }).pipe(Effect.provide(memory))
);

it.effect("rejects new graphs before replacing a working head when a dependency cannot be deployed", () =>
    Effect.gen(function* () {
        const host = yield* makeHost();
        yield* host.deploy("writing", graph, { expected: null });
        const binding = yield* host.bind("writing", api);
        const active = yield* binding.get(principal);
        const anonymous = s.ontology({});
        const anonymousGraph = build(
            provide(makeImplementation(module.ontology, { ...module, imports: { other: anonymous } }), {
                other: makeImplementation(anonymous),
            })
        );
        expect(yield* Effect.isFailure(host.publish(anonymousGraph))).toBe(true);
        const other = s.ontology({ id: "other" });
        const unresolved = build(
            provide(makeImplementation(module.ontology, { ...module, imports: { other } }), {
                other: adapter(other, "other"),
            })
        );
        const id = yield* host.publish(unresolved);
        expect(yield* Effect.isFailure(host.deploy("writing", id, { expected: 1 }))).toBe(true);
        expect(yield* Effect.isFailure(host.deploy("writing", graph, { expected: null }))).toBe(true);
        expect(yield* host.current("writing")).toMatchObject({ generation: 1, release: graph.id });
        expect((yield* active.backend.applyAction(request)).outcome).toBe("committed");
    }).pipe(Effect.provide(memory))
);

it.effect("malformed untyped callers never reach a provider, even with an empty context contract", () =>
    Effect.gen(function* () {
        let checks = 0;
        const welcome = s.ontology({ id: "welcome" });
        const host = yield* makeHost({
            providers: [
                adapterProvider("welcome", {
                    version: "1",
                    open: () =>
                        Effect.sync(() => {
                            checks++;
                            return makeOntologyBackend({
                                name: "welcome",
                                ir: welcome,
                                sourceId: "welcome",
                                supportsIdempotency: false,
                                execute: objectExecutor(() => Effect.succeed({ rows: [], complete: true })),
                                applyAction: () => Effect.die("unexpected action"),
                                executeFunction: () => Effect.die("unexpected function"),
                            });
                        }),
                }),
            ],
        });
        yield* host.deploy("site", build(adapter(welcome, "welcome")));
        const site = yield* host.bind("site", welcome);
        // @ts-expect-error Do not silently discard a retired access policy on an untyped host.
        expect(yield* Effect.isFailure(makeHost({ authorize: () => Effect.void }))).toBe(true);
        // @ts-expect-error Old instance selectors must never fall through to a shared root.
        expect(yield* Effect.isFailure(site.get({}, { document: "other" }))).toBe(true);
        for (const caller of [[], false, 42, null, new Map(), new Date(), undefined]) {
            expect(
                yield* Effect.result(site.get(caller as unknown as Record<string, unknown>))
            ).toMatchObject({
                _tag: "Failure",
                failure: { operation: "context" },
            });
        }
        expect(checks).toBe(0);
        expect((yield* site.get({})).context).toEqual({});
        expect(checks).toBe(1);
    }).pipe(Effect.provide(memory))
);

it.effect("pins the driver on the deployment independently of the portable release", () =>
    Effect.gen(function* () {
        const external = s.ontology({ id: "directory" });
        const graph = build(adapter(makeImplementation(external, { version: "1.0.0" }), "directory"));
        const catalog = makeDeployments(
            (yield* (yield* Platform).acquire({ namespace: "site", owner: "deployments" })).tables
        );
        const opened: string[] = [];
        const start = (version: string) =>
            makeHost({
                deployments: catalog,
                providers: [
                    adapterProvider("directory", {
                        version,
                        open: () =>
                            Effect.sync(() => {
                                opened.push(version);
                                return makeOntologyBackend({
                                    name: "directory",
                                    ir: external,
                                    sourceId: "directory",
                                    supportsIdempotency: false,
                                    execute: objectExecutor(() =>
                                        Effect.succeed({ rows: [], complete: true })
                                    ),
                                    applyAction: () => Effect.die("unexpected action"),
                                    executeFunction: () => Effect.die("unexpected function"),
                                });
                            }),
                    }),
                ],
            });
        const one = yield* start("driver-1");
        const initial = yield* one.deploy("site", graph);
        expect(initial).toMatchObject({ changed: true, generation: 1, adapters: { directory: "driver-1" } });
        expect(yield* Effect.isFailure(one.bind("site", { ontology: external, range: "^2.0.0" }))).toBe(true);
        const binding = yield* one.bind("site", { ontology: external, range: "^1.0.0" });
        const active = yield* binding.get({});
        const two = yield* start("driver-2");
        const fresh = yield* two.bind("site", external);
        expect(yield* Effect.isFailure(fresh.get({}))).toBe(true);
        expect(opened).toEqual(["driver-1"]);
        const next = yield* two.deploy("site", graph, { expected: 1 });
        expect(next).toMatchObject({
            changed: true,
            release: initial.release,
            generation: 2,
            adapters: { directory: "driver-2" },
        });
        expect((yield* two.deploy("site", graph, { expected: 2 })).changed).toBe(false);
        expect(yield* Effect.isFailure(binding.get({}))).toBe(true);
        expect(yield* Effect.result(queryData(active.backend, { select: [] }))).toMatchObject({
            _tag: "Failure",
            failure: { kind: "ViewReplaced" },
        });
        yield* fresh.get({});
        expect(opened).toEqual(["driver-1", "driver-2"]);
    }).pipe(Effect.provide(memory))
);

it.live(
    "a reviewed plan is deterministic, does not publish, open adapters or load code, and fences stale deployments",
    () =>
        Effect.gen(function* () {
            let loads = 0;
            const opens: string[] = [];
            const data = s.ontology({ id: "source" });
            const app = s.ontology({
                id: "showcase",
                objectTypes: {
                    Item: s.objectType({
                        primaryKey: "id",
                        properties: { id: s.string(), source: s.ontologyReference(data) },
                    }),
                },
                functions: { lookup: s.functionSignature({ parameters: {}, returnType: s.string() }) },
            });
            const source = (label: string) => ({
                version: label + "-1",
                open: () =>
                    Effect.sync(() => {
                        opens.push(label);
                        return makeOntologyBackend({
                            name: label,
                            ir: data,
                            sourceId: label,
                            applyAction: () => Effect.die("not called"),
                            executeFunction: () => Effect.die("not called"),
                            networks: [],
                            supportsIdempotency: false,
                            execute: objectExecutor(() => Effect.succeed({ rows: [], complete: true })),
                        });
                    }),
            });
            const host = yield* makeHost({
                providers: [
                    adapterProvider("remote", source("public")),
                    adapterProvider("local", source("member")),
                ],
                loadJavaScript: () =>
                    Effect.sync(() => {
                        loads++;
                        return { lookup: () => "test" };
                    }),
            });
            const graph = build(
                provide(
                    makeImplementation(app, {
                        functions: { lookup: { javascript: "private executable" } },
                        imports: { defaultSource: data },
                    }),
                    { source: adapter(data, "local"), defaultSource: adapter(data, "remote") }
                )
            );
            const plan = yield* host.plan("site", graph);
            expect(plan).toEqual(yield* host.plan("site", graph));
            expect(plan).toMatchObject({
                name: "site",
                adapters: { remote: "public-1", local: "member-1" },
                expected: null,
                changed: true,
                generation: 1,
            });
            expect(plan.nodes.find((n) => n.ontology === "showcase")).toMatchObject({
                storage: "isolated",
                change: "add",
                imports: { source: { via: "reference" }, defaultSource: { via: "import" } },
            });
            expect(
                plan.nodes
                    .map((n) => (n.adapter && "name" in n.adapter ? n.adapter.name : undefined))
                    .filter(Boolean)
                    .sort()
            ).toEqual(["local", "remote"]);
            expect(JSON.stringify(plan)).not.toContain("private executable");
            expect(yield* Effect.isFailure(host.current("site"))).toBe(true);
            expect(yield* Effect.isFailure(host.plan("site", graph.id))).toBe(true);
            expect(yield* Effect.isFailure(host.deploy({ ...plan }))).toBe(true);
            expect(loads).toBe(0);
            expect(opens).toEqual([]);
            yield* host.deploy(plan);
            expect(loads).toBe(1);
            expect(opens).toEqual([]);
            expect(yield* Effect.flip(host.deploy(plan))).toMatchObject({ kind: "Conflict" });
            const again = yield* host.plan("site", graph.id);
            expect(again.changed).toBe(false);
            expect(again.nodes.every((node) => node.change === "keep")).toBe(true);
            const other = yield* makeHost();
            expect(yield* Effect.isFailure(other.plan("plan", graph))).toBe(true);
        }).pipe(Effect.scoped, Effect.provide(memory))
);

it.live("a served application can only narrow an authorized binding", () =>
    Effect.gen(function* () {
        const host = yield* makeHost();
        yield* host.deploy("notes", graph);
        const root = yield* host.bind("notes", api);
        const home = yield* root.get(principal);
        const ids = yield* home.projected({ objectTypes: { Note: ["id"] } });
        const editor = yield* home.projected(exports);
        expect(editor.replicaIdentity?.key).not.toBe(ids.replicaIdentity?.key);
        expect(yield* Effect.isFailure(ids.backend.applyAction(request))).toBe(true);
        yield* editor.backend.applyAction(request);
        expect((yield* readObjects(ids.backend, rows)).rows).toEqual([{ key: "1", value: { id: "1" } }]);
        expect(JSON.stringify(yield* ids.backend.changes!.pull({}))).not.toMatch(
            /first|private payload|internal|alice/
        );
        expect(yield* Effect.isFailure(ids.projected(exports))).toBe(true);
        const other = yield* (yield* root.get({ ...principal, user: "bob" })).projected(exports);
        expect((yield* readObjects(other.backend, rows)).rows).toEqual([]);
    }).pipe(Effect.provide(memory))
);

it.effect("refuses an unbound store at plan time without creating a deployment", () =>
    Effect.gen(function* () {
        const host = yield* makeHost();
        const source = build(owned(module, { storage: isolated("archive") }));
        expect(yield* Effect.isFailure(host.plan("reports", source))).toBe(true);
        expect(yield* Effect.isFailure(host.deploy("reports", source))).toBe(true);
        expect(yield* Effect.isFailure(host.current("reports"))).toBe(true);
        expect(() => build(owned(module, { history: { maxCommits: -1 } }))).toThrow();
        expect(() => owned(module, { storage: volatileStorage(), history: { maxCommits: 10 } })).toThrow();
    }).pipe(Effect.provide(memory))
);
it.effect("a named persistent store can retain action receipts without retaining replay history", () =>
    Effect.gen(function* () {
        const host = yield* makeHost();
        const storage = isolated("archive");
        const choice = build(owned(module, { storage, history: { maxCommits: 0 } }));
        const plan = yield* host.plan("reports", choice);
        expect(plan.nodes[0]).toMatchObject({ storage, history: { maxCommits: 0 } });
        yield* host.deploy(plan);
        const binding = yield* host.bind("reports", api);
        const { backend } = yield* binding.get(principal);
        expect(backend.changes).toBeUndefined();
        expect(backend.watch).toBeDefined();
        const response = yield* backend.applyAction(request);
        expect((yield* backend.applyAction(request)).outcome).toEqual(response.outcome);
        expect((yield* readObjects(backend, rows)).rows).toHaveLength(1);
        expect(yield* Effect.isFailure(host.plan("reports", build(owned(module, { storage }))))).toBe(true);
        expect(
            yield* Effect.isFailure(
                host.deploy("reports", build(owned(module, { history: { maxCommits: 0 } })))
            )
        ).toBe(true);
        expect((yield* readObjects(backend, rows)).rows).toHaveLength(1);
    }).pipe(Effect.provide(memory.pipe(Platform.withStorage("archive", Platform.layer(MemoryRuntime.layer)))))
);
