import { protocolValueCodec } from "@party-stack/ontology-backend/protocol";
import { ownedFixture } from "@party-stack/ontology-backend/testing";
import { Type } from "@party-stack/ontology-spec";
import { TemporalTimestamp } from "@party-stack/ontology-spec/effect";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Table } from "@party-stack/ontology-storage/tables";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect, Schema } from "effect";
import { expect, test } from "vite-plus/test";
import { makeReplicaPartitionCatalog } from "./registry.js";
import type { StoredReplicaPartition } from "./registry.js";
import type { OntologyDescription } from "@party-stack/ontology-backend/description";

const ir = { types: [], objectTypes: [], linkTypes: [], actionTypes: [], functions: [] };
test("catalog retains a portable accepted bootstrap before the next replica opens and removes it on forget", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const backend = yield* ownedFixture({
                    ir,
                    tables: yield* Memory.make(),
                    namespace: "owned",
                    mutators: {},
                });
                const at = Schema.decodeUnknownSync(Schema.toCodecJson(TemporalTimestamp))(
                    "2026-11-09T12:34:56.123456789Z"
                );
                const context = { user: "alice", at, labels: new Set(["saved"]), optional: undefined };
                const bootstrap: OntologyDescription = {
                    version: 1,
                    sourceId: backend.sourceId,
                    definitionHash: "accepted-definition",
                    context,
                    supportsIdempotency: true,
                    delivery: true,
                    changes: { mode: "journal", watch: true },
                    watch: true,
                    resolveActionParameters: false,
                    system: false,
                    attachments: { stage: false },
                    encrypted: false,
                };
                const catalog = yield* makeReplicaPartitionCatalog();
                yield* Effect.scoped(
                    catalog.open("issues", {
                        definition: { kind: "static", ir },
                        backend,
                        context,
                        bootstrap,
                        live: false,
                    })
                );
                // A new catalog reads durable metadata without opening a data
                // replica or contacting a provider to rediscover the definition.
                const reopened = yield* makeReplicaPartitionCatalog();
                // It keeps the partition and the account it belongs to, not the definition: a
                // replica's definition is in its own storage.
                expect(yield* reopened.lookup("issues")).toEqual({
                    ontology: "issues",
                    partition: { owner: "alice", namespace: "issues" },
                    context,
                    bootstrap,
                });
                expect(
                    yield* reopened.lookup("issues", { owner: "bob", namespace: "issues" })
                ).toBeUndefined();
                expect(
                    yield* reopened.lookup("issues", { owner: "alice", namespace: "other" })
                ).toBeUndefined();
                const record = yield* reopened.lookup("issues", { owner: "alice", namespace: "issues" });
                expect(record?.bootstrap?.context?.at).toEqual(at);
                expect(record?.bootstrap?.context?.labels).toEqual(new Set(["saved"]));
                yield* reopened.forget("issues");
                expect(yield* reopened.lookup("issues")).toBeUndefined();
                expect(yield* reopened.partitions).toEqual([]);
            }).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
        )
    );
});

test("a tenant partition keeps separate device data for authenticated users", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const definition = {
                    ...ir,
                    context: {
                        type: Type.struct({
                            fields: ["tenant", "user"].map((name) => ({
                                name,
                                displayName: name,
                                type: Type.string({}),
                            })),
                        }),
                    },
                };
                const backend = yield* ownedFixture({
                    ir: definition,
                    tables: yield* Memory.make(),
                    namespace: "shared",
                    mutators: {},
                });
                const catalog = yield* makeReplicaPartitionCatalog();
                const open = Effect.fnUntraced(function* (user: string) {
                    yield* Effect.scoped(
                        catalog.open("shared", {
                            definition: { kind: "static", ir: definition },
                            backend,
                            context: { user, tenant: "one" },
                            live: false,
                        })
                    );
                    return (yield* catalog.lookup("shared"))!.partition;
                });
                const first = yield* open("alice");
                expect(yield* open("bob")).not.toEqual(first);
                expect(yield* open("alice")).toEqual(first);
            }).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
        )
    );
});

test("catalog bootstrap updates preserve the accepted record on source or context rejection", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const boundIR = { ...ir, types: [{ name: "Value", type: Type.string({}) }] };
                const backend = yield* ownedFixture({
                    ir: boundIR,
                    tables: yield* Memory.make(),
                    namespace: "owned",
                    mutators: {},
                });
                const context = { user: "alice" };
                const bootstrap: OntologyDescription = {
                    version: 1,
                    sourceId: backend.sourceId,
                    context,
                    supportsIdempotency: true,
                };
                const catalog = yield* makeReplicaPartitionCatalog();
                // Keep the volatile test store alive across replica owner
                // scopes, as a durable driver would across process restarts.
                yield* (yield* Platform).acquire({ owner: "alice", namespace: "issues" });
                yield* Effect.scoped(
                    catalog.open("issues", {
                        definition: { kind: "static", ir: boundIR },
                        backend,
                        context,
                        bootstrap,
                        live: false,
                    })
                );
                for (const description of [
                    { ...bootstrap, context: { user: "bob" } },
                    { ...bootstrap, sourceId: "different-source" },
                    { ...bootstrap, speculative: { delivery: false, updateView: false } },
                ]) {
                    expect(yield* Effect.result(catalog.saveBootstrap("issues", description))).toMatchObject({
                        _tag: "Failure",
                        failure: { kind: "SourceMismatch" },
                    });
                    expect((yield* catalog.lookup("issues"))?.bootstrap).toEqual(bootstrap);
                }
                expect(yield* Effect.result(catalog.saveBootstrap("missing", bootstrap))).toMatchObject({
                    _tag: "Failure",
                    failure: { kind: "NotFound" },
                });
                const refreshed = { ...bootstrap, definitionHash: "accepted-current-hash", watch: true };
                yield* catalog.saveBootstrap("issues", refreshed);
                expect((yield* catalog.lookup("issues"))?.bootstrap).toEqual(refreshed);
            }).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
        )
    );
});

test("catalog reads legacy inventory entries without inventing an offline bootstrap", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const metadata = yield* (yield* Platform).acquire({
                    owner: "replica-registry",
                    namespace: "default",
                });
                const inventory = Table.make<StoredReplicaPartition>({ name: "replica-partitions" });
                const old = { ontology: "legacy", partition: { owner: "alice", namespace: "legacy-v1" } };
                yield* metadata.tables.put(inventory, "legacy", old);
                const catalog = yield* makeReplicaPartitionCatalog();
                expect(yield* catalog.lookup("legacy")).toEqual(old);
                expect(yield* catalog.partitions).toEqual([old]);
                expect((yield* metadata.tables.get(inventory, "legacy"))?.bootstrap).toBeUndefined();
            }).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
        )
    );
});

test("only an exact legacy account selector can reclaim queued work, including a second restart", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const platform = yield* Platform;
                const metadata = yield* platform.acquire({ owner: "replica-registry", namespace: "default" });
                const inventory = Table.make<unknown>({ name: "replica-partitions" });
                const backend = yield* ownedFixture({
                    ir,
                    tables: yield* Memory.make(),
                    namespace: "source",
                    mutators: {},
                });
                const catalog = yield* makeReplicaPartitionCatalog();
                const owner = (name: string) => "context:" + JSON.stringify([[[name], "string", "alice"]]);
                const legacy = (field: string) => ({
                    ontology: "notes",
                    partition: { namespace: "notes", owner: owner(field) },
                    context: { [field]: "alice" },
                });
                const open = (user: string) =>
                    Effect.scoped(
                        catalog.open("notes", {
                            definition: { kind: "static", ir },
                            backend,
                            context: { user },
                            live: false,
                        })
                    );
                const seed = (field: string) =>
                    metadata.tables.put(inventory, "notes", {
                        ...legacy(field),
                        context: Schema.encodeSync(
                            protocolValueCodec(Schema.Record(Schema.String, Schema.Unknown))
                        )(legacy(field).context),
                    });
                yield* seed("tenant");
                expect((yield* Effect.flip(open("alice"))).kind).toBe("SourceMismatch");
                expect(yield* catalog.lookup("notes")).toEqual(legacy("tenant"));
                yield* seed("userId");
                expect((yield* Effect.flip(open("bob"))).kind).toBe("SourceMismatch");
                for (let i = 0; i < 2; i++) {
                    yield* open("alice");
                    expect((yield* catalog.lookup("notes"))?.partition).toEqual(legacy("userId").partition);
                }
            })
        ).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
    );
});
