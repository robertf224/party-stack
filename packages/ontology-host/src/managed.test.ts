import { BackendError } from "@party-stack/ontology-backend";
import { ownedFixture } from "@party-stack/ontology-backend/testing";
import { makeReplicaPartitionCatalog } from "@party-stack/ontology-replica/registry";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Table } from "@party-stack/ontology-storage/tables";
import {
    MemoryBlobBytesStore,
    MemoryRuntime,
    Runtime,
    RuntimePartition,
    Runtimes,
} from "@party-stack/runtime";
import { Effect, Layer } from "effect";
import { expect, test, vi } from "vite-plus/test";
import { makeReplicaHost } from "./managed.js";
import type { StoredReplicaPartition } from "@party-stack/ontology-replica/registry";

const ir = { types: [], objectTypes: [], linkTypes: [], actionTypes: [], functions: [] };
test("registry shares scoped replicas and can forget a stored partition after credentials expire", async () => {
    const resolved = vi.fn();
    const destroyed: string[] = [];
    let authenticated = true;
    const platform = Layer.effect(
        Runtime,
        Effect.gen(function* () {
            const partition = yield* RuntimePartition;
            return yield* Runtime.make({
                tables: yield* Memory.make(),
                blobBytes: new MemoryBlobBytesStore(),
                destroy: Effect.sync(() => {
                    destroyed.push(partition.namespace);
                }),
            });
        })
    );
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const backend = yield* ownedFixture({
                    ir,
                    tables: yield* Memory.make(),
                    namespace: "owned",
                    mutators: {},
                });
                const registry = yield* makeReplicaHost({
                    idleRetentionMs: 0,
                    resolve: () =>
                        Effect.suspend(() => {
                            resolved();
                            return authenticated
                                ? Effect.succeed({
                                      definition: { kind: "static", ir },
                                      context: {},
                                      backend,
                                      namespace: "cached-issues",
                                  })
                                : Effect.fail(
                                      new BackendError({
                                          operation: "resolve",
                                          kind: "Unauthenticated",
                                          retryable: false,
                                          message: "Expired",
                                      })
                                  );
                        }),
                });
                yield* Effect.scoped(
                    Effect.gen(function* () {
                        const first = yield* registry.get("issues");
                        const second = yield* registry.get("issues");
                        expect(first).toBe(second);
                    })
                );
                expect(resolved).toHaveBeenCalledTimes(1);
                authenticated = false;
                yield* registry.forget("issues");
                expect(resolved).toHaveBeenCalledTimes(1);
                expect(destroyed).toEqual(["cached-issues"]);
                expect(yield* registry.partitions).toEqual([]);
            }).pipe(Effect.provide(Runtimes.layer(platform)))
        )
    );
});

test("registry rejects two simultaneous replica owners for the same persistent partition", async () => {
    const platform = Layer.effect(
        Runtime,
        Effect.gen(function* () {
            return yield* Runtime.make({
                tables: yield* Memory.make(),
                blobBytes: new MemoryBlobBytesStore(),
            });
        })
    );
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const backend = yield* ownedFixture({
                    ir,
                    tables: yield* Memory.make(),
                    namespace: "owned",
                    mutators: {},
                });
                const registry = yield* makeReplicaHost({
                    resolve: () =>
                        Effect.succeed({
                            definition: { kind: "static", ir },
                            backend,
                            namespace: "same-partition",
                        }),
                });
                yield* registry.get("first-name");
                expect(yield* Effect.result(registry.get("second-name"))).toMatchObject({
                    _tag: "Failure",
                    failure: { kind: "InvalidConfiguration" },
                });
            }).pipe(Effect.provide(Runtimes.layer(platform)))
        )
    );
});

test("default registry preserves existing data namespaces and leaves legacy catalogs untouched", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const runtimes = yield* Runtimes;
                const legacyCatalog = yield* runtimes.acquire({
                    owner: "replica-registry",
                    namespace: "old-notes-id",
                });
                const inventory = Table.make<StoredReplicaPartition>({ name: "replica-partitions" });
                const stored = {
                    ontology: "notes",
                    partition: { owner: "anonymous", namespace: "notes-v1" },
                };
                yield* legacyCatalog.tables.put(inventory, "notes", stored);
                const cached = yield* runtimes.acquire(stored.partition);
                const marker = Table.make<string>({ name: "existing-data" });
                yield* cached.tables.put(marker, "saved", "preserved");
                const backend = yield* ownedFixture({
                    ir,
                    tables: yield* Memory.make(),
                    namespace: "owned",
                    mutators: {},
                });
                const registry = yield* makeReplicaHost({
                    resolve: () =>
                        Effect.succeed({
                            definition: { kind: "static", ir },
                            backend,
                            namespace: "notes-v1",
                            live: false,
                        }),
                });
                expect(yield* registry.partitions).toEqual([]);
                const current = yield* registry.get("notes");
                expect(current.runtime).toBe(cached);
                expect(yield* current.runtime.tables.get(marker, "saved")).toBe("preserved");
                expect(yield* registry.partitions).toEqual([{ ...stored, context: {} }]);
                expect(yield* legacyCatalog.tables.get(inventory, "notes")).toEqual(stored);
                const defaultCatalog = yield* runtimes.acquire({
                    owner: "replica-registry",
                    namespace: "default",
                });
                expect(yield* defaultCatalog.tables.get(inventory, "notes")).toMatchObject(stored);
            }).pipe(Effect.provide(Runtimes.layer(MemoryRuntime.layer)))
        )
    );
});

test("explicit scopes isolate catalog and default or overridden data namespaces", async () => {
    const opened: RuntimePartition["Service"][] = [];
    const platform = Layer.effect(
        Runtime,
        Effect.gen(function* () {
            opened.push(yield* RuntimePartition);
            return yield* MemoryRuntime.make();
        })
    );
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const backend = yield* ownedFixture({
                    ir,
                    tables: yield* Memory.make(),
                    namespace: "owned",
                    mutators: {},
                });
                const first = yield* makeReplicaHost({
                    scope: "a:b",
                    resolve: (ontology) =>
                        Effect.succeed({
                            definition: { kind: "static", ir },
                            backend,
                            live: false,
                            namespace: ontology === "overridden" ? "shared" : undefined,
                        }),
                });
                const second = yield* makeReplicaHost({
                    scope: "a",
                    resolve: () =>
                        Effect.succeed({
                            definition: { kind: "static", ir },
                            backend,
                            namespace: "b:shared",
                            live: false,
                        }),
                });
                const one = yield* first.get("overridden");
                expect(one.runtime.namespace).toBe(JSON.stringify(["replica-scope", "a:b", "shared"]));
                expect(yield* second.partitions).toEqual([]);
                const two = yield* second.get("overridden");
                expect(two.runtime.namespace).toBe(JSON.stringify(["replica-scope", "a", "b:shared"]));
                expect(one.runtime.owner).toBe(two.runtime.owner);
                const marker = Table.make<string>({ name: "scoped-data" });
                yield* one.runtime.tables.put(marker, "key", "first only");
                expect(yield* two.runtime.tables.get(marker, "key")).toBeUndefined();
                const fallback = yield* first.get("defaulted");
                expect(fallback.runtime.namespace).toBe(
                    JSON.stringify(["replica-scope", "a:b", "defaulted"])
                );
                expect((yield* first.partitions).map((entry) => entry.ontology).sort()).toEqual([
                    "defaulted",
                    "overridden",
                ]);
                expect((yield* second.partitions).map((entry) => entry.ontology)).toEqual(["overridden"]);
                expect(
                    opened
                        .filter((partition) => partition.owner === "replica-registry")
                        .map((p) => p.namespace)
                ).toEqual([JSON.stringify(["replica-scope", "a:b"]), JSON.stringify(["replica-scope", "a"])]);
            }).pipe(Effect.provide(Runtimes.layer(platform)))
        )
    );
});

test("registry and catalog reject an explicitly empty scope", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                expect(yield* Effect.result(makeReplicaPartitionCatalog(""))).toMatchObject({
                    _tag: "Failure",
                    failure: { kind: "InvalidConfiguration" },
                });
                expect(
                    yield* Effect.result(
                        makeReplicaHost({
                            scope: "",
                            resolve: () => Effect.die("Invalid configuration must not resolve a replica"),
                        })
                    )
                ).toMatchObject({ _tag: "Failure", failure: { kind: "InvalidConfiguration" } });
            }).pipe(Effect.provide(Runtimes.layer(MemoryRuntime.layer)))
        )
    );
});
