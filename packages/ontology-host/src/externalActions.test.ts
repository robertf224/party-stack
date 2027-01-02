import { it } from "@effect/vitest";
import { supportsActionRetry } from "@party-stack/ontology-backend";
import { deploy } from "@party-stack/ontology-backend/owned";
import { CurrentUser } from "@party-stack/ontology-backend/policy";
import { implementOntology, schema as s } from "@party-stack/ontology-spec";
import { eq, user, literal, sub, field, selectField } from "@party-stack/ontology-spec/query/ir";
import { build, buildModule, decodeRelease, encodeRelease } from "@party-stack/ontology-storage/module";
import { transactionMode } from "@party-stack/ontology-storage/tables";
import { MemoryRuntime, Platform, Runtime } from "@party-stack/runtime";
import { makeTestRuntime, memoryRuntimeFixture } from "@party-stack/runtime/testing";
import { Effect } from "effect";
import { expect } from "vite-plus/test";
import { actionProvider } from "./index.js";
import { makeHost } from "./index.js";

const orders = s.ontology({
    id: "orders",
    user: s.string(),
    objectTypes: { Order: s.objectType({ primaryKey: "id", properties: { id: s.string() } }) },
    actionTypes: ({ createObject, objectReference }) => ({
        place: s.actionType({
            parameters: { id: s.string() },
            program: (args) => [createObject("Order", args)],
        }),
        ship: s.actionType({
            parameters: { order: objectReference("Order"), owner: s.string() },
            returnType: s.string(),
        }),
    }),
    policy: {
        objects: {
            select: [
                sub("orders", {
                    from: { source: { objectType: "Order" }, binding: "o" },
                    select: [selectField("id", field("o", "id"))],
                }),
            ],
        },
        actions: [
            { actionType: "place", check: literal(true) },
            {
                actionType: "ship",
                check: eq(user(), literal("alice")),
                bind: [{ parameter: "owner", expression: user() }],
            },
        ],
    },
});
const service = implementOntology(orders, {
    actionTypes: { ship: { external: "carrier", version: "1" } },
});
const graph = build(service);
const place = { name: "place", id: "local", parameters: { id: "box" } };
const ship = { name: "ship", id: "remote", parameters: { order: "box" } };

it.effect("a host rejects an invalid external receipt promise before installation", ({ expect }) =>
    Effect.gen(function* () {
        for (const receipts of [
            { sourceId: " ", resultRetentionMs: 1000 },
            { sourceId: "carrier", resultRetentionMs: -1 },
            { sourceId: "carrier", resultRetentionMs: 0.1 },
            { sourceId: "carrier", resultRetentionMs: Number.POSITIVE_INFINITY },
        ]) {
            const host = yield* makeHost({
                providers: [
                    actionProvider("carrier", {
                        version: "1",
                        receipts,
                        run: () => Effect.die("unexpected"),
                    }),
                ],
            });
            expect(yield* Effect.flip(host.deploy("shipping", graph))).toMatchObject({
                kind: "InvalidConfiguration",
            });
        }
    }).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
);

it.effect("a host resolves external actions before deployment and keeps each action's retry guarantee", () =>
    Effect.gen(function* () {
        const missing = yield* makeHost();
        expect(yield* Effect.isFailure(missing.deploy("shipping", graph))).toBe(true);
        const wrong = yield* makeHost({
            providers: [actionProvider("carrier", { version: "2", run: () => Effect.die("wrong") })],
        });
        expect(yield* Effect.isFailure(wrong.deploy("shipping", graph))).toBe(true);
        const calls: unknown[] = [];
        const host = yield* makeHost({
            providers: [
                actionProvider("carrier", {
                    version: "1",
                    run: (_storage, request) =>
                        Effect.gen(function* () {
                            calls.push({
                                user: yield* CurrentUser,
                                parameters: request.parameters,
                                id: request.id,
                            });
                            return "tracking";
                        }),
                }),
            ],
        });
        yield* host.deploy("shipping", graph);
        const binding = yield* host.bind("shipping", orders);
        const { backend } = yield* binding.get({ user: "alice" });
        const other = yield* binding.get({ user: "bob" });
        expect(supportsActionRetry(backend, "place")).toBe(true);
        expect(supportsActionRetry(backend, "ship")).toBe(false);
        expect(yield* Effect.isFailure(backend.applyAction(ship))).toBe(true);
        const receipt = yield* backend.applyAction(place);
        expect(yield* backend.applyAction(place)).toEqual(receipt);
        expect(yield* Effect.isFailure(other.backend.applyAction(ship))).toBe(true);
        expect(calls).toEqual([]);
        expect(yield* backend.applyAction(ship)).toMatchObject({
            outcome: "committed",
            operationId: "remote",
            result: "tracking",
        });
        expect(calls).toEqual([
            { user: "alice", parameters: { owner: "alice", order: "box" }, id: "remote" },
        ]);
    }).pipe(Effect.scoped, Effect.provide(Platform.layer(MemoryRuntime.layer)))
);

it.effect("provider calls never enter a local transaction or manufacture a receipt for a bad response", () =>
    Effect.gen(function* () {
        const runtime = yield* makeTestRuntime(memoryRuntimeFixture("account", "orders"));
        const release = buildModule(service);
        const copy = decodeRelease(encodeRelease(release), release.id);
        expect(copy.manifest.implementation.actionTypes?.ship).toMatchObject({
            kind: "external",
            version: "1",
        });
        const calls: unknown[] = [];
        const installation = yield* deploy(copy, {
            externalActions: {
                carrier: {
                    version: "1",
                    run: (storage) =>
                        Effect.gen(function* () {
                            calls.push(yield* transactionMode(runtime.tables));
                            yield* storage.transaction((tx) => tx.put("Order", { id: "from-provider" }));
                            return 1;
                        }),
                },
            },
        }).pipe(Effect.provideService(Runtime, runtime));
        const owner = yield* installation.open;
        yield* owner.applyAction(place);
        const request = { ...ship, parameters: { ...ship.parameters, owner: "alice" } };
        expect(yield* Effect.isFailure(owner.storage.transaction(() => owner.applyAction(request)))).toBe(
            true
        );
        expect(calls).toHaveLength(0);
        const result = yield* Effect.result(owner.applyAction(request));
        expect(result).toMatchObject({
            _tag: "Failure",
            failure: { kind: "InvalidResponse", actionOutcome: "unknown" },
        });
        expect(calls).toEqual([undefined]);
        expect(yield* owner.storage.read((tx) => tx.get("Order", "from-provider"))).toMatchObject({
            id: "from-provider",
        });
    })
);

it.effect(
    "a local provider mutation and receipt roll back together and cleanup follows the winning commit",
    () =>
        Effect.gen(function* () {
            const runtime = yield* makeTestRuntime(memoryRuntimeFixture("local", "orders"));
            const cleaned: string[] = [];
            let invalid = true;
            const installation = yield* deploy(buildModule(service), {
                externalActions: {
                    carrier: {
                        version: "1",
                        mutate: (tx, { parameters }) =>
                            Effect.gen(function* () {
                                const id = parameters.order as string;
                                yield* tx.delete("Order", id);
                                return {
                                    result: invalid ? 1 : "shipped",
                                    afterCommit: (storage) =>
                                        Effect.gen(function* () {
                                            expect(yield* transactionMode(runtime.tables)).toBeUndefined();
                                            expect(
                                                yield* storage.read((reader) => reader.get("Order", id))
                                            ).toBeUndefined();
                                            cleaned.push(id);
                                        }),
                                };
                            }),
                    },
                },
            }).pipe(Effect.provideService(Runtime, runtime));
            const request = { ...ship, parameters: { ...ship.parameters, owner: "alice" } };
            const first = yield* Effect.scoped(
                Effect.gen(function* () {
                    const owner = yield* installation.open;
                    expect(supportsActionRetry(owner, "ship")).toBe(true);
                    yield* owner.applyAction(place);
                    const original = () => owner.storage.read((reader) => reader.get("Order", "box"));

                    expect(yield* Effect.result(owner.applyAction(request))).toMatchObject({
                        _tag: "Failure",
                        failure: { kind: "InvalidResponse", actionOutcome: "not-committed" },
                    });
                    expect(yield* original()).toMatchObject({ id: "box" });
                    invalid = false;
                    expect(
                        yield* Effect.isFailure(owner.storage.transaction(() => owner.applyAction(request)))
                    ).toBe(true);
                    expect(yield* original()).toMatchObject({ id: "box" });
                    expect(cleaned).toEqual([]);
                    const [one, two] = yield* Effect.all(
                        [owner.applyAction(request), owner.applyAction(request)],
                        {
                            concurrency: "unbounded",
                        }
                    );
                    expect(one).toMatchObject({
                        outcome: "committed",
                        result: "shipped",
                        affected: [{ objectType: "Order", keys: ["box"] }],
                    });
                    expect(two).toEqual(one);
                    return one;
                })
            );
            expect(yield* (yield* installation.open).applyAction(request)).toEqual(first);
            expect(cleaned).toEqual(["box"]);
        }).pipe(Effect.scoped)
);
