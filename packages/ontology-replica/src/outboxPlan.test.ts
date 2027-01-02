import { it } from "@effect/vitest";
import {
    objectExecutor,
    readObjects,
    BackendError,
    makeOntologyBackend,
    requestBudget,
    type RequestBudget,
} from "@party-stack/ontology-backend";
import { OntologyDescriptionCodec } from "@party-stack/ontology-backend/description";
import { compileObjectSubset } from "@party-stack/ontology-backend/subset";
import { ownedFixture } from "@party-stack/ontology-backend/testing";
import { schema as s, inputPath } from "@party-stack/ontology-spec";
import { lookup, updateObject } from "@party-stack/ontology-spec/program";
import { concat } from "@party-stack/ontology-spec/query";
import { evaluateQuery } from "@party-stack/ontology-storage";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import {
    independentActions,
    compileActionDependencies,
    type ActionDependencies,
    recordKey,
} from "@party-stack/ontology-storage/module";
import { Deferred, Effect, Exit, Fiber, Schema, Scope, Stream } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";
import { makeCachedProxy, makeReplica } from "./testing.js";
import type { ReplicaOutboxPolicy } from "./policies.js";
import type { ActionReceipt } from "@party-stack/ontology-backend";

const ir = s.ontology({
    id: "counter",
    objectTypes: {
        Counter: s.objectType({ primaryKey: "id", properties: { id: s.string(), count: s.integer() } }),
    },
    actionTypes: { increment: s.actionType({ parameters: { target: s.string() } }) },
});

const increment = (id: string, target = id) => ({ id, name: "increment", parameters: { target } });
const problem = (retryable: boolean, unknown = false) =>
    new BackendError({
        operation: "applyAction",
        kind: retryable ? "Unavailable" : "Forbidden",
        retryable,
        message: unknown ? "Reply lost." : "Action rejected.",
        actionOutcome: unknown ? "unknown" : "not-committed",
    });

const setup = Effect.fnUntraced(function* (options?: {
    readonly budget?: RequestBudget;
    readonly maxConcurrentRequests?: number;
    readonly throughCache?: boolean;
    readonly onRead?: Effect.Effect<void>;
    readonly idempotent?: boolean;
    readonly certified?: boolean;
    readonly broad?: boolean;
    readonly read?: "row" | "subset";
    readonly writeOnReplay?: "present" | "absent";
    readonly before?: (id: string, attempt: number) => Effect.Effect<void, BackendError>;
    readonly after?: (id: string, attempt: number) => Effect.Effect<void, BackendError>;
}) {
    const tables = yield* Memory.make();
    const calls: string[] = [];
    const outcomes = new Map<string, ActionReceipt>();
    const rows = new Map(["a", "b", "c", "d"].map((id) => [id, 0]));
    let scans = 0;
    let unavailable = false;
    const backend = makeOntologyBackend({
        ir,
        name: "counter",
        requestBudget: options?.budget,
        maxConcurrentRequests: options?.maxConcurrentRequests,
        sourceId: "counters",
        execute: objectExecutor((request) =>
            Effect.flatMap(compileObjectSubset(ir, request), (subset) =>
                Effect.gen(function* () {
                    scans++;
                    if (options?.onRead) yield* options.onRead;
                    if (unavailable) return yield* problem(true);
                    return {
                        rows: evaluateQuery(
                            [...rows].map(([key, count]) => ({ key, value: { id: key, count } })),
                            subset.query
                        ),
                        complete: true,
                    };
                })
            )
        ),
        action: () => ({
            supportsIdempotency: options?.idempotent ?? true,
            access:
                options?.certified === false
                    ? undefined
                    : { reads: [], writes: [{ objectType: "Counter", key: inputPath("target") }] },
            apply: ({ id, parameters }) =>
                Effect.gen(function* () {
                    calls.push(id);
                    const attempt = calls.filter((i) => i === id).length;
                    if (options?.before) yield* options.before(id, attempt);
                    const prior = outcomes.get(id);
                    if (prior) return prior;
                    const key = String(parameters.target);
                    rows.set(key, (rows.get(key) ?? 0) + 1);
                    const receipt: ActionReceipt = {
                        operationId: id,
                        outcome: "committed",
                        ...(!options?.broad && { affected: [{ objectType: "Counter", keys: [key] }] }),
                    };
                    outcomes.set(id, receipt);
                    if (options?.after) yield* options.after(id, attempt);
                    return receipt;
                }),
        }),
        executeFunction: () => Effect.succeed(undefined),
    });
    const observed: number[][] = [];
    const open = (
        outbox: ReplicaOutboxPolicy = { maxConcurrentActions: 2, retryDelayMs: 0 },
        startSync = false
    ) =>
        Effect.gen(function* () {
            let current: Effect.Success<ReturnType<typeof makeReplica>> | undefined;
            const server = options?.throughCache
                ? yield* makeCachedProxy({
                      backend,
                      replica: yield* makeReplica({
                          namespace: "counters-cache",
                          ir,
                          backend,
                          tables: yield* Memory.make(),
                          execute: () => Effect.void,
                          startSync: false,
                          objectCacheGc: false,
                      }),
                  })
                : backend;
            const replica = yield* makeReplica({
                namespace: "counters",
                ir,
                tables,
                backend: server,
                startSync,
                outbox,
                execute: (tx, invocation) =>
                    Effect.gen(function* () {
                        const key = String(invocation.parameters.target);
                        if (options?.read === "row") {
                            const a = yield* tx.get("Counter", "a");
                            if (key === "b" && options.writeOnReplay === (a ? "present" : "absent"))
                                yield* tx.put("Counter", { id: "a", count: 1 });
                        }
                        if (options?.read === "subset") yield* tx.loadSubset("Counter", {});
                        const prior = yield* tx.get("Counter", key);
                        yield* tx.put("Counter", { id: key, count: Number(prior?.count ?? 0) + 1 });
                    }),
                publish: Effect.gen(function* () {
                    if (current)
                        observed.push([
                            Number((yield* current.get("Counter", "a"))?.count ?? 0),
                            Number((yield* current.get("Counter", "b"))?.count ?? 0),
                        ]);
                }).pipe(Effect.orDie),
            });
            current = replica;
            return replica;
        });
    return {
        open,
        backend,
        calls,
        outcomes,
        observed,
        scans: () => scans,
        disconnect: (offline: boolean) => {
            unavailable = offline;
        },
    };
});

it.effect("overlaps disjoint keys, waits for predecessors and confirms a group in one base write", () =>
    Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        const first = yield* Deferred.make<void>();
        const f = yield* setup({
            broad: true,
            after: (id) =>
                id === "a"
                    ? Deferred.succeed(first, undefined).pipe(Effect.andThen(Deferred.await(gate)))
                    : Effect.void,
        });
        const replica = yield* f.open();
        yield* replica.demand({ objectType: "Counter" });
        yield* replica.syncOnce;
        for (const request of [increment("a"), increment("a2", "a"), increment("b"), increment("c")])
            yield* replica.enqueue(request);
        f.observed.length = 0;
        const worker = yield* Effect.forkChild(replica.syncOnce);
        yield* Deferred.await(first);
        for (let i = 0; i < 25 && !f.outcomes.has("b"); i++) yield* Effect.yieldNow;
        expect([...f.calls].sort((a, b) => a.localeCompare(b))).toEqual(["a", "b"]);
        const at = f.scans();
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(worker);
        expect(f.calls.slice(2).sort((a, b) => a.localeCompare(b))).toEqual(["a2", "c"]);
        expect(f.scans() - at).toBe(2);
        expect(yield* replica.pending).toEqual([]);
        expect((yield* replica.get("Counter", "a"))?.count).toBe(2);
        expect(f.observed.length).toBeGreaterThan(0);
        for (const pair of f.observed) expect(pair).toEqual([2, 1]);
    })
);

it.effect(
    "does not retry a sibling with a saved receipt, even after an interrupted send and a cold open",
    () =>
        Effect.gen(function* () {
            const f = yield* setup({ broad: true, after: (id) => (id === "a" ? Effect.never : Effect.void) });
            const scope = yield* Scope.make();
            const replica = yield* Scope.provide(f.open(), scope);
            yield* Scope.provide(replica.demand({ objectType: "Counter" }), scope);
            yield* replica.syncOnce;
            yield* replica.enqueue(increment("a"));
            yield* replica.enqueue(increment("b"));
            const worker = yield* Effect.forkChild(replica.syncOnce);
            for (let i = 0; i < 100 && !(yield* replica.pending).some((p) => p.receipt); i++)
                yield* Effect.yieldNow;
            yield* Fiber.interrupt(worker);
            expect((yield* replica.pending).map((a) => a.state)).toEqual(["sending", "acknowledged"]);
            yield* Scope.close(scope, Exit.void);
            f.observed.length = 0;
            const reopened = yield* f.open({ maxConcurrentActions: 1 });
            yield* reopened.demand({ objectType: "Counter" });
            yield* reopened.syncOnce;
            expect(f.calls.sort((a, b) => a.localeCompare(b))).toEqual(["a", "a", "b"]);
            expect(yield* reopened.pending).toEqual([]);
            for (const pair of f.observed) expect(pair).toEqual([1, 1]);
        })
);

it.effect("a rejection stops new admissions without stranding an accepted sibling", () =>
    Effect.gen(function* () {
        const f = yield* setup({ before: (id) => (id === "a" ? Effect.fail(problem(false)) : Effect.void) });
        const replica = yield* f.open();
        for (const id of ["a", "b", "c"]) yield* replica.enqueue(increment(id));
        expect((yield* Effect.result(replica.syncOnce))._tag).toBe("Failure");
        expect((yield* replica.pending).map((p) => [p.invocation.id, p.state])).toEqual([
            ["a", "blocked"],
            ["c", "queued"],
        ]);
        expect((yield* replica.receipt("b"))?.outcome).toBe("committed");
        expect((yield* replica.get("Counter", "b"))?.count).toBe(1);
        yield* replica.syncOnce;
        expect([...f.calls].sort((a, b) => a.localeCompare(b))).toEqual(["a", "b"]);
    })
);

it.effect("a blocked predecessor does not turn a retriable lost reply into a terminal failure", () =>
    Effect.gen(function* () {
        const f = yield* setup({
            before: (id) => (id === "a" ? Effect.fail(problem(false)) : Effect.void),
            after: (id) => (id === "b" ? Effect.fail(problem(true, true)) : Effect.void),
        });
        const replica = yield* f.open();
        for (const id of ["a", "b", "c"]) yield* replica.enqueue(increment(id));
        expect((yield* Effect.result(replica.syncOnce))._tag).toBe("Failure");
        expect((yield* replica.pending).find((e) => e.invocation.id === "b")?.blockedBy).toBeUndefined();
        yield* replica.syncOnce;
        expect((yield* replica.receipt("b"))?.outcome).toBe("committed");
        expect(f.calls.sort((a, b) => a.localeCompare(b))).toEqual(["a", "b", "b"]);
        expect((yield* replica.pending).map((e) => e.invocation.id)).toEqual(["a", "c"]);
    })
);

it.effect("retries one failed combined read-back without submitting again", () =>
    Effect.gen(function* () {
        const f = yield* setup();
        const replica = yield* f.open();
        yield* replica.enqueue(increment("a"));
        yield* replica.enqueue(increment("b"));
        f.disconnect(true);
        expect((yield* Effect.result(replica.syncOnce))._tag).toBe("Failure");
        expect((yield* replica.pending).map((e) => e.state)).toEqual(["acknowledged", "acknowledged"]);
        expect(f.scans()).toBe(1);
        f.disconnect(false);
        yield* replica.syncOnce;
        expect(f.scans()).toBe(2);
        expect(f.calls.sort((a, b) => a.localeCompare(b))).toEqual(["a", "b"]);
        expect(yield* replica.pending).toEqual([]);
    })
);

it.effect("only certified, independent, retry-safe writes overlap on an opted-in queue", () =>
    Effect.gen(function* () {
        for (const configuration of [
            { outbox: {} },
            { idempotent: false },
            { certified: false },
            { read: "row" },
            { read: "subset" },
            { outbox: { maxConcurrentActions: 2, failureStrategy: "discard-all" } },
        ] as const) {
            const f = yield* setup({ ...configuration, before: () => Effect.fail(problem(false)) });
            const replica = yield* f.open("outbox" in configuration ? configuration.outbox : undefined);
            yield* replica.enqueue(increment("a"));
            yield* replica.enqueue(increment("b"));
            expect((yield* Effect.result(replica.syncOnce))._tag).toBe("Failure");
            expect(f.calls).toEqual(["a"]);
        }
    })
);

it.effect("rejects invalid concurrency before admitting an action", () =>
    Effect.gen(function* () {
        const f = yield* setup();
        for (const concurrency of [-1, 0, 0.5, NaN, Infinity])
            expect((yield* Effect.flip(f.open({ maxConcurrentActions: concurrency }))).kind).toBe(
                "InvalidConfiguration"
            );
    })
);

const native = s.ontology({
    id: "native",
    objectTypes: {
        Item: s.objectType({ primaryKey: "id", properties: { id: s.string(), text: s.string() } }),
    },
    actionTypes: ({ createObject, objectReference }) => ({
        create: s.actionType({
            parameters: { id: s.string(), text: s.string() },
            program: (params) => [createObject("Item", params)],
        }),
        change: s.actionType({
            parameters: { item: objectReference("Item"), text: s.string() },
            program: ({ item, text }) => [updateObject(item, { text })],
        }),
        custom: s.actionType({
            parameters: { id: s.string(), text: s.string() },
            program: (params) => [createObject("Item", params)],
        }),
    }),
});

for (const mixed of [false, true]) {
    it.effect(
        "owned actions infer conflicts and consume " +
            (mixed ? "mixed" : "journal") +
            " receipts after an interrupted reply",
        () =>
            Effect.gen(function* () {
                const owner = yield* ownedFixture({
                    namespace: "owner",
                    ir: native,
                    tables: yield* Memory.make(),
                    mutators: { custom: () => Effect.void },
                });
                expect(owner.actionCapabilities?.map((c) => [c.name, c.access])).toEqual([
                    ["create", { reads: [], writes: [{ objectType: "Item", key: inputPath("id") }] }],
                    ["change", { reads: [], writes: [{ objectType: "Item", key: inputPath("item") }] }],
                    ["custom", undefined],
                ]);
                const applied: string[] = [];
                const replica = yield* makeReplica({
                    namespace: "client",
                    ir: native,
                    tables: yield* Memory.make(),
                    startSync: false,
                    backend: {
                        ...owner,
                        applyAction: (action) =>
                            Effect.gen(function* () {
                                applied.push(action.id);
                                const receipt = yield* owner.applyAction(action);
                                if (action.id === "one" && applied.filter((id) => id === "one").length === 1)
                                    return yield* problem(true, true);
                                if (mixed && action.id === "two") return { ...receipt, cursor: undefined };
                                return receipt;
                            }),
                    },
                    outbox: { maxConcurrentActions: 2, retryDelayMs: 0 },
                    execute: (tx, { parameters: p }) => tx.put("Item", { id: p.id ?? p.item, text: p.text }),
                });
                yield* replica.demand({ objectType: "Item" });
                yield* replica.syncOnce;
                for (const [id, key] of [
                    ["one", "a"],
                    ["two", "b"],
                ] as const)
                    yield* replica.enqueue({ id, name: "create", parameters: { id: key, text: id } });
                yield* replica.enqueue({
                    id: "three",
                    name: "change",
                    parameters: { item: "a", text: "edited" },
                });
                expect((yield* Effect.result(replica.syncOnce))._tag).toBe("Failure");
                expect(applied.slice().sort((a, b) => a.localeCompare(b))).toEqual(["one", "two"]);
                expect((yield* replica.pending).map((e) => e.state)).toEqual([
                    "queued",
                    "acknowledged",
                    "queued",
                ]);
                // No journal page may overtake an unknown dispatch outcome.
                expect(yield* replica.confirmed.get("Item", "b")).toBeUndefined();
                yield* replica.syncOnce;
                expect(applied.slice(2)).toEqual(["one", "three"]);
                expect(yield* replica.pending).toEqual([]);
                expect((yield* replica.confirmed.get("Item", "a"))?.text).toBe("edited");
                expect((yield* replica.confirmed.get("Item", "b"))?.text).toBe("two");
            })
    );
}

it.effect.prop(
    "only a read and another read may overlap on the same key, including skipped predecessors",
    [
        Schema.Array(
            Schema.Array(
                Schema.Tuple([
                    Schema.Boolean,
                    Schema.Literals(["A1", "A2", "A3", "A*", "B1", "B2", "B*", "C1"]),
                ])
            ).check(Schema.isMinLength(1), Schema.isMaxLength(7))
        ).check(Schema.isMaxLength(32)),
        Schema.Literals([1, 2, 4, 8]),
    ],
    ([sets, limit]) =>
        Effect.sync(() => {
            const plan = new Map<string, ActionDependencies>();
            for (const [i, keys] of sets.entries()) {
                const access: ActionDependencies = { reads: new Map(), writes: new Map() };
                for (const [write, key] of keys) {
                    const target = write ? access.writes : access.reads;
                    if (key[1] === "*") target.set(key[0]!, "all");
                    else recordKey(target, key[0]!, key[1]!);
                }
                plan.set(String(i), access);
            }
            // Compare against every earlier pair directly, independent of
            // the planner's type indexes, widening and prefix coalescing.
            const expected = sets.flatMap((keys, i) =>
                sets
                    .slice(0, i)
                    .some((previous) =>
                        previous.some(([firstWrite, a]) =>
                            keys.some(
                                ([secondWrite, b]) =>
                                    (firstWrite || secondWrite) &&
                                    (a === b || (a[0] === b[0] && (a[1] === "*" || b[1] === "*")))
                            )
                        )
                    )
                    ? []
                    : [String(i)]
            );
            expect(independentActions(plan, limit)).toEqual(expected.slice(0, limit));
        }),
    { arbitrary: { runs: 260, seed: "action-dependencies" } }
);

it("evaluates expression keys, resolves lists, and treats unproven inputs as barriers", () => {
    const capability = {
        name: "change",
        access: {
            reads: [{ objectType: "Project", key: inputPath("scope", "project") }],
            writes: [{ objectType: "Item", key: inputPath("target") }],
        },
        supportsIdempotency: true,
        validate: false,
        resolveParameters: false,
    };
    const scope = { project: "p" };
    const resolve = compileActionDependencies(capability);
    const access = (target: unknown) => resolve?.({ target, scope });
    for (const target of [undefined, null, NaN, [], ["a", null], true, {}])
        expect(access(target)).toBeUndefined();
    expect(access([1, "1", 1])).toEqual({
        reads: new Map([["Project", new Set(["p"])]]),
        writes: new Map([["Item", new Set([1, "1"])]]),
    });
    expect(
        compileActionDependencies({
            ...capability,
            access: { reads: [{ objectType: "Item" }], writes: [] },
        })?.(increment("a").parameters)
    ).toEqual({ reads: new Map([["Item", "all"]]), writes: new Map() });
    expect(compileActionDependencies({ ...capability, access: { reads: [], writes: [] } })).toBeUndefined();
});
it.effect("overlapping speculative reads alone can share a batch", () =>
    Effect.gen(function* () {
        const f = yield* setup({ read: "row", before: () => Effect.fail(problem(false)) });
        const replica = yield* f.open();
        // Both read Counter/a. The first two only write b and c. The final
        // write to a must stay queued until their outcome has been resolved.
        for (const id of ["b", "c", "a"]) yield* replica.enqueue(increment(id));
        expect((yield* Effect.result(replica.syncOnce))._tag).toBe("Failure");
        expect(f.calls.sort()).toEqual(["b", "c"]);
    })
);

for (const condition of ["present", "absent"] as const)
    it.effect("rebase replaces the access mode of an existing key (write if " + condition + ")", () =>
        Effect.gen(function* () {
            const f = yield* setup({
                read: "row",
                writeOnReplay: condition,
                before: () => Effect.fail(problem(false)),
            });
            const replica = yield* f.open();
            for (const id of ["a", "b", "c"]) yield* replica.enqueue(increment(id));
            // Removing the initial write changes b's prediction from read to
            // write or the reverse without changing any of its dependency keys.
            yield* replica.remove("a");
            expect((yield* Effect.result(replica.syncOnce))._tag).toBe("Failure");
            expect(f.calls.sort()).toEqual(condition === "absent" ? ["b"] : ["b", "c"]);
        })
    );

it.effect("an arriving live-query frame cannot replay a prediction over its own unconfirmed commit", () =>
    Effect.gen(function* () {
        const execute = (tx: import("@party-stack/ontology-backend/owned").OwnedTransaction) =>
            Effect.gen(function* () {
                const before = yield* tx.get("Counter", "a");
                yield* tx.put("Counter", { id: "a", count: Number(before?.count ?? 0) + 1 });
            });
        const owner = yield* ownedFixture({
            namespace: "counter",
            ir,
            tables: yield* Memory.make(),
            mutators: { increment: execute },
        });
        let lost = true;
        const replica = yield* makeReplica({
            namespace: "selected",
            ir,
            tables: yield* Memory.make(),
            startSync: false,
            outbox: { maxConcurrentActions: 3, retryDelayMs: 0 },
            execute,
            backend: {
                ...owner,
                changes: undefined,
                applyAction: (req) =>
                    Effect.gen(function* () {
                        const receipt = yield* owner.applyAction(req);
                        if (lost) {
                            lost = false;
                            return yield* problem(true, true);
                        }
                        return receipt;
                    }),
            },
        });
        yield* replica.demand({ objectType: "Counter" });
        yield* replica.enqueue(increment("a"));
        expect((yield* Effect.result(replica.syncOnce))._tag).toBe("Failure");
        const opened = yield* replica.openParentDelivery();
        const pull = yield* Stream.toPull(opened.subscription.frames);
        const frame = (yield* pull)[0]!;
        const receiving = yield* Effect.forkChild(
            Effect.result(replica.receiveDelivery(frame, opened.generation))
        );
        for (let i = 0; i < 20 && !receiving.pollUnsafe(); i++) yield* Effect.yieldNow;
        expect((yield* replica.get("Counter", "a"))?.count).toBe(1);
        expect(receiving.pollUnsafe()).toBeUndefined();
        yield* replica.syncOnce;
        const result = yield* Fiber.join(receiving);
        if (result._tag === "Failure") expect(result.failure.kind).toBe("ViewReplaced");
        expect((yield* replica.get("Counter", "a"))?.count).toBe(1);
    })
);

it.effect(
    "the background worker drains independent offline actions together with selected delivery running",
    () =>
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const owner = yield* ownedFixture({
                namespace: "active",
                ir: native,
                tables: yield* Memory.make(),
                mutators: { custom: () => Effect.void },
            });
            const release = yield* Deferred.make<void>();
            const first = yield* Deferred.make<void>();
            const second = yield* Deferred.make<void>();
            const calls: string[] = [];
            const open = (startSync: boolean) =>
                makeReplica({
                    namespace: "mobile",
                    ir: native,
                    tables,
                    startSync,
                    outbox: { maxConcurrentActions: 2 },
                    backend: {
                        ...owner,
                        applyAction: (req) =>
                            Effect.gen(function* () {
                                calls.push(req.id);
                                const receipt = yield* owner.applyAction(req);
                                yield* Deferred.succeed(req.id === "a" ? first : second, undefined);
                                if (req.id === "a") yield* Deferred.await(release);
                                return receipt;
                            }),
                    },
                    execute: (tx, request) => tx.put("Item", request.parameters),
                });
            yield* Effect.scoped(
                Effect.gen(function* () {
                    const offline = yield* open(false);
                    for (const id of ["a", "b"])
                        yield* offline.enqueue({ id, name: "create", parameters: { id, text: "created" } });
                })
            );
            const client = yield* open(true);
            yield* client.demand({ objectType: "Item" });
            yield* Deferred.await(first);
            for (let i = 0; i < 100 && !(yield* Deferred.isDone(second)); i++) yield* Effect.yieldNow;
            expect(yield* Deferred.isDone(second)).toBe(true);
            yield* Deferred.succeed(release, undefined);
            yield* client.syncOnce;
            expect(calls.sort((a, b) => a.localeCompare(b))).toEqual(["a", "b"]);
            expect(yield* client.pending).toEqual([]);
            expect((yield* client.confirmed.get("Item", "a"))?.text).toBe("created");
            expect((yield* client.confirmed.get("Item", "b"))?.text).toBe("created");
        })
);

it.effect(
    "direct and cached outboxes wait behind cold reads without charging queue time as an uncertain submission",
    () =>
        Effect.gen(function* () {
            const budget = requestBudget(1);
            const started = yield* Deferred.make<void>();
            const release = yield* Deferred.make<void>();
            const reader = yield* setup({
                budget,
                onRead: Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release))),
            });
            const writer = yield* setup({ budget });
            const other = yield* setup({ budget, throughCache: true });
            const r = yield* reader.open();
            const w = yield* writer.open({ maxConcurrentActions: 4, timeoutMs: 10 });
            const v = yield* other.open({ maxConcurrentActions: 2, timeoutMs: 10 });
            yield* r.demand({ objectType: "Counter" });
            const scan = yield* Effect.forkChild(r.syncOnce);
            yield* Deferred.await(started);
            yield* w.enqueue(increment("a"));
            yield* w.enqueue(increment("b"));
            yield* v.enqueue(increment("c"));
            const one = yield* Effect.forkChild(w.syncOnce);
            const two = yield* Effect.forkChild(v.syncOnce);
            yield* TestClock.adjust(500);
            expect(writer.calls).toEqual([]);
            expect(other.calls).toEqual([]);
            yield* Deferred.succeed(release, undefined);
            yield* Fiber.join(scan);
            yield* Fiber.join(one);
            yield* Fiber.join(two);
            expect(writer.calls).toEqual(["a", "b"]);
            expect(other.calls).toEqual(["c"]);
            expect(yield* w.pending).toEqual([]);
            expect(yield* v.pending).toEqual([]);
        })
);

it.effect("cancelled reads and failed actions return capacity to waiting requests", () =>
    Effect.gen(function* () {
        const budget = requestBudget(1);
        const entered = yield* Deferred.make<void>();
        const active = yield* Effect.forkChild(
            budget.run(Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)))
        );
        yield* Deferred.await(entered);
        const f = yield* setup({ budget, before: () => Effect.fail(problem(false)) });
        const replica = yield* f.open();
        yield* replica.enqueue(increment("a"));
        const write = yield* Effect.forkChild(Effect.result(replica.syncOnce));
        yield* TestClock.adjust(1);
        expect(f.calls).toEqual([]);
        yield* Fiber.interrupt(active);
        expect((yield* Fiber.join(write))._tag).toBe("Failure");
        const read = yield* setup({ budget });
        const ready = yield* read.open();
        yield* ready.demand({ objectType: "Counter" });
        yield* ready.syncOnce;
        expect(read.scans()).toBe(1);
        expect(f.calls).toEqual(["a"]);
    })
);

it.effect("a fork cannot reuse an expired request slot", () =>
    Effect.gen(function* () {
        const budget = requestBudget(1);
        const ready = yield* Deferred.make<void>();
        const ran = yield* Deferred.make<void>();
        const pending = yield* budget.run(
            Effect.forkChild(
                Deferred.await(ready).pipe(Effect.andThen(budget.run(Deferred.succeed(ran, undefined))))
            )
        );
        yield* budget.run(
            Effect.gen(function* () {
                yield* Deferred.succeed(ready, undefined);
                yield* TestClock.adjust(1);
                expect(yield* Deferred.isDone(ran)).toBe(false);
            })
        );
        yield* Fiber.join(pending);
        expect(yield* Deferred.isDone(ran)).toBe(true);
    })
);

it("rejects invalid request budgets", () => {
    for (const n of [0, NaN, -1, 0.5, Infinity]) expect(() => requestBudget(n)).toThrow(RangeError);
});

it.effect("inferred reads and computed keys survive the backend protocol and sparse outbox planning", () =>
    Effect.gen(function* () {
        const directory = s.ontology({
            id: "directory",
            objectTypes: {
                Project: s.objectType({
                    primaryKey: "id",
                    properties: { id: s.string(), label: s.string() },
                }),
                Task: s.objectType({ primaryKey: "id", properties: { id: s.string(), label: s.string() } }),
            },
            actionTypes: ({ createObject, objectReference }) => ({
                add: s.actionType({
                    parameters: { project: objectReference("Project"), name: s.string() },
                    program: ({ project, name }) => [
                        createObject("Task", { id: concat("task/", name), label: lookup(project).label }),
                    ],
                }),
                rename: s.actionType({
                    parameters: { project: objectReference("Project"), label: s.string() },
                    program: ({ project, label }) => [updateObject(project, { label })],
                }),
            }),
        });
        const owner = yield* ownedFixture({
            namespace: "directory",
            ir: directory,
            tables: yield* Memory.make(),
            mutators: {},
        });
        const description = Schema.decodeUnknownSync(OntologyDescriptionCodec)(
            JSON.parse(
                JSON.stringify(
                    Schema.encodeSync(OntologyDescriptionCodec)({
                        version: 3,
                        sourceId: "dir",
                        supportsIdempotency: true,
                        actionCapabilities: owner.actionCapabilities,
                    })
                )
            )
        );
        const plan = new Map<string, ActionDependencies>();
        for (const [id, name, project] of [
            ["a", "add", "p"],
            ["b", "add", "p"],
            ["rename", "rename", "p"],
            ["blocked", "add", "p"],
            ["alsoBlocked", "add", "other"],
            ["c", "add", "other"],
        ] as const) {
            const capability = description.actionCapabilities?.find((a) => a.name === name);
            const dependencies =
                capability &&
                compileActionDependencies(capability)?.({
                    project,
                    name: id === "alsoBlocked" ? "blocked" : id,
                    label: "q",
                });
            if (!dependencies) throw new Error("No dependency proof for " + id);
            plan.set(id, dependencies);
        }
        expect(plan.get("a")).toEqual({
            reads: new Map([["Project", new Set(["p"])]]),
            writes: new Map([["Task", new Set(["task/a"])]]),
        });
        expect(independentActions(plan, 6)).toEqual(["a", "b", "c"]);
    })
);
it.effect(
    "typed request limits span direct calls and outboxes without counting admission toward timeout",
    () =>
        Effect.gen(function* () {
            const entered = yield* Deferred.make<void>();
            const resume = yield* Deferred.make<void>();
            const f = yield* setup({
                maxConcurrentRequests: 1,
                onRead: Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(resume))),
            });
            const replica = yield* f.open({ timeoutMs: 5, maxConcurrentActions: 4 });
            const load = yield* Effect.forkChild(
                readObjects(f.backend, { from: { source: { objectType: "Counter" }, binding: "c" } })
            );
            yield* Deferred.await(entered);
            yield* replica.enqueue(increment("a"));
            const attempt = yield* Effect.forkChild(replica.syncOnce);
            const direct = yield* Effect.forkChild(f.backend.applyAction(increment("b")));
            yield* TestClock.adjust(100);
            expect(f.calls).toEqual([]);
            yield* Deferred.succeed(resume, undefined);
            yield* Fiber.join(load);
            yield* Fiber.join(attempt);
            yield* Fiber.join(direct);
            expect(f.calls.sort()).toEqual(["a", "b"]);
            expect(yield* replica.pending).toEqual([]);
        })
);
