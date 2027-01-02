import {
    objectResult,
    coverageSelection,
    objectExecutor,
    queryData,
    readObjects,
    BackendError,
    makeOntologyBackend,
} from "@party-stack/ontology-backend";
import { makeMetadataBackend } from "@party-stack/ontology-backend/meta";
import { compileObjectSubset } from "@party-stack/ontology-backend/subset";
import { schema as s, Type } from "@party-stack/ontology-spec";
import metaOntology from "@party-stack/ontology-spec/meta";
import { equalValues } from "@party-stack/ontology-spec/query/ir";
import { evaluateQuery } from "@party-stack/ontology-storage";
import * as MemoryTables from "@party-stack/ontology-storage/memory/tables";
import {
    alwaysOnlineConnectivity,
    makeNetworkLinks,
    MemoryRuntime,
    Runtime,
    Platform,
} from "@party-stack/runtime";
import { Effect, PubSub, Stream, SubscriptionRef } from "effect";
import { expect, test } from "vite-plus/test";
import { makeReplica } from "./make.js";
import { followMetaReplica } from "./metaDefinition.js";
import { makeReplica as makeStorageReplica } from "./service.js";
import type { OntologyBackendService } from "@party-stack/ontology-backend";
import type { OntologyIR } from "@party-stack/ontology-spec";

const type = (name: string, extra: OntologyIR["objectTypes"][number]["properties"] = []) => ({
    name,
    displayName: name,
    pluralDisplayName: `${name}s`,
    primaryKey: "id",
    properties: [{ name: "id", displayName: "Id", type: Type.string({}) }, ...extra],
});
const v1: OntologyIR = {
    types: [],
    linkTypes: [],
    functions: [],
    actionTypes: [],
    objectTypes: [type("Item"), type("Other")],
};
const label = { name: "label", displayName: "Label", type: Type.string({}) };

/** Metadata that can be edited and taken offline. Watches report each edit. */
const editableMetadata = (
    initial: OntologyIR,
    options: { readonly slow?: string; readonly release?: boolean } = {}
) =>
    Effect.gen(function* () {
        let generation = 0;
        const publish = (ir: OntologyIR) => {
            generation++;
            const release = { id: "release-" + generation, generation };
            return makeMetadataBackend(ir, options.release ? { release } : {});
        };
        let current = publish(initial);
        const predictions = new Map<string, unknown>();
        let edited = false;
        let offline = false;
        const edits = yield* PubSub.unbounded<void>();
        const reads: string[] = [];
        const unavailable = () =>
            new BackendError({
                operation: "loadSubset",
                kind: "Unavailable",
                retryable: true,
                message: "Offline.",
            });
        const backend: OntologyBackendService = {
            ...current,
            execute: (requestDocument, requestSettings) => {
                if (requestSettings?.coverage)
                    return coverageSelection(requestDocument, requestSettings).pipe(
                        Effect.flatMap((subset) => {
                            return Effect.suspend(() => {
                                if (offline) return Effect.fail(unavailable());
                                const objectType = subset.from.source.objectType;
                                reads.push(objectType);
                                const load = readObjects(current, subset).pipe(
                                    Effect.tap(({ rows }) =>
                                        Effect.sync(() => {
                                            if (objectType === "Prediction")
                                                for (const row of rows)
                                                    predictions.set(String(row.key), row.value.program);
                                        })
                                    )
                                );
                                // After an edit, this type's metadata arrives later than the rest.
                                return edited && objectType === options.slow
                                    ? Effect.delay(load, "300 millis")
                                    : load;
                            });
                        }),
                        Effect.map((snapshot) => objectResult(snapshot))
                    );
                return (() => {
                    const document = requestDocument;
                    const settings = requestSettings;
                    return offline ? Effect.fail(unavailable()) : queryData(current, document, settings);
                })().pipe(Effect.map((data) => ({ data })));
            },

            watch: () =>
                Effect.map(PubSub.subscribe(edits), (subscription) =>
                    Stream.fromSubscription(subscription).pipe(Stream.as("reset" as const))
                ),
        };
        return {
            backend,
            reads,
            predictions,
            edit: (next: OntologyIR) =>
                Effect.suspend(() => {
                    current = publish(next);
                    edited = true;
                    return PubSub.publish(edits, undefined);
                }),
            setOffline: (value: boolean) =>
                Effect.sync(() => {
                    offline = value;
                }),
        };
    });

const dataBackend = (ir: OntologyIR) =>
    makeOntologyBackend({
        ir,
        name: "data",
        sourceId: "data",
        supportsIdempotency: true,
        executeFunction: () => Effect.void,
        execute: objectExecutor((request) =>
            Effect.map(compileObjectSubset(ir, request), (subset) => ({
                complete: true,
                rows: evaluateQuery(
                    subset.objectType === "Item" ? [{ key: "a", value: { id: "a" } }] : [],
                    subset.query ?? {}
                ),
            }))
        ),
        applyAction: (request) => Effect.succeed({ operationId: request.id, outcome: "committed" as const }),
    });

const names = (ir: OntologyIR) => ir.objectTypes.map((objectType) => objectType.name);
const itemProperties = (ir: OntologyIR) =>
    ir.objectTypes
        .find((objectType) => objectType.name === "Item")!
        .properties.map((property) => property.name);

test("a dynamic definition opens under the selected metadata and follows edits to it", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const metadata = yield* editableMetadata(v1);
                const runtime = yield* (yield* Platform).acquire({ owner: "anonymous", namespace: "meta" });
                const replica = yield* makeReplica({
                    definition: {
                        kind: "dynamic",
                        meta: metadata.backend,
                        select: { objectTypeNames: ["Item"], actionTypeNames: [] },
                    },
                    backend: (ir) => Effect.sync(() => dataBackend(ir)),
                    onDefinitionChange: "reset",
                }).pipe(Effect.provideService(Runtime, runtime));
                expect(names(replica.ir)).toEqual(["Item"]);

                const seen = yield* SubscriptionRef.make<OntologyIR[]>([]);
                yield* replica.definition.changes.pipe(
                    Stream.runForEach((ir) => SubscriptionRef.update(seen, (all) => [...all, ir])),
                    Effect.forkScoped
                );
                // A type outside the selection is not part of the definition.
                yield* metadata.edit({ ...v1, objectTypes: [type("Item"), type("Other", [label])] });
                // A selected type's edit reopens the replica under it.
                yield* metadata.edit({ ...v1, objectTypes: [type("Item", [label]), type("Other", [label])] });
                const reopened = yield* replica.definition.changes.pipe(
                    Stream.filter((ir) => itemProperties(ir).includes("label")),
                    Stream.runHead
                );
                expect(reopened._tag).toBe("Some");
                expect(names(replica.ir)).toEqual(["Item"]);
                yield* SubscriptionRef.changes(seen).pipe(
                    Stream.filter((all) => all.length >= 2),
                    Stream.runHead
                );
                expect((yield* SubscriptionRef.get(seen)).map(itemProperties)).toEqual([
                    ["id"],
                    ["id", "label"],
                ]);
                expect(
                    yield* replica.readSubset({ from: { source: { objectType: "Item" }, binding: "item" } })
                ).toEqual([]);
            }).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
        )
    );
});

test("a dynamic definition opens offline from the metadata it read before", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const metadata = yield* editableMetadata({
                ...v1,
                objectTypes: [type("Item", [label]), type("Other")],
            });
            // The storage outlives each replica, as a device's does across restarts.
            const runtime = yield* (yield* Platform).acquire({ owner: "anonymous", namespace: "offline" });
            const open = Effect.gen(function* () {
                return yield* makeReplica({
                    definition: {
                        kind: "dynamic",
                        meta: metadata.backend,
                        select: { objectTypeNames: ["Item"] },
                    },
                    backend: (ir) => Effect.sync(() => dataBackend(ir)),
                    onDefinitionChange: "reset",
                }).pipe(Effect.provideService(Runtime, runtime));
            });
            yield* Effect.scoped(
                Effect.map(open, (replica) => expect(itemProperties(replica.ir)).toEqual(["id", "label"]))
            );
            yield* metadata.setOffline(true);
            const reads = metadata.reads.length;
            yield* Effect.scoped(
                Effect.map(open, (replica) => expect(itemProperties(replica.ir)).toEqual(["id", "label"]))
            );
            expect(metadata.reads.length).toBe(reads);
        }).pipe(Effect.scoped, Effect.provide(Platform.layer(MemoryRuntime.layer)))
    );
});

test("a cached projected release replays offline intent when only its prediction changes", async () => {
    const projected = (id: string) =>
        s.ontology({
            objectTypes: { Item: s.objectType({ primaryKey: "id", properties: { id: s.string() } }) },
            actionTypes: ({ createObject }) => ({
                add: s.actionType({ parameters: {}, prediction: () => [createObject("Item", { id })] }),
                other: s.actionType({
                    parameters: {},
                    prediction: () => [createObject("Item", { id: "other" })],
                }),
            }),
        });
    const before = projected("first");
    const after = projected("second");
    const request = { id: "queued", name: "add", parameters: {} };
    const links = (catalog: boolean, data: boolean) => [
        { kind: "wifi" as const, available: catalog, networks: ["catalog"] },
        { kind: "ethernet" as const, available: data, networks: ["data"] },
    ];
    await Effect.runPromise(
        Effect.gen(function* () {
            const metadata = yield* editableMetadata(before, { release: true });
            const runtime = yield* (yield* Platform).acquire({ owner: "anonymous", namespace: "artifacts" });
            const networkLinks = yield* makeNetworkLinks(links(true, true));
            const sent: string[] = [];
            const open = makeReplica({
                definition: {
                    kind: "dynamic",
                    meta: { ...metadata.backend, networks: ["catalog"] },
                    select: { actionTypeNames: ["add"] },
                },
                backend: {
                    ...dataBackend(before),
                    networks: ["data"],
                    applyAction: (action) =>
                        Effect.sync(() => {
                            sent.push(action.id);
                            return { operationId: action.id, outcome: "committed" as const };
                        }),
                },
            }).pipe(Effect.provideService(Runtime, { ...runtime, networkLinks }));
            const verify = Effect.fnUntraced(function* (replica: Effect.Success<typeof open>, id: string) {
                expect(yield* replica.outbox.entries).toMatchObject([
                    { state: "queued", invocation: request, prediction: "applied" },
                ]);
                expect(yield* replica.get("Item", id)).toEqual({ id });
                expect(yield* replica.confirmed.get("Item", id)).toBeUndefined();
                expect(yield* replica.confirmed.get("Item", "a")).toEqual({ id: "a" });
                expect(sent).toEqual([]);
            });
            yield* Effect.scoped(
                Effect.gen(function* () {
                    const r = yield* open;
                    expect(r.ir.actionTypes.map((a) => a.name)).toEqual(["add"]);
                    expect(r.ir.actionTypes[0]!.program).toBeUndefined();
                    expect([...metadata.predictions.values()]).toEqual([before.actionTypes[0]!.prediction]);
                    yield* r.demand.acquire(
                        { from: { source: { objectType: "Item" }, binding: "i" } },
                        { resultType: "complete" }
                    );
                })
            );
            // Only metadata and application tables survive closing each scope.
            yield* networkLinks.set(links(false, false));
            const reads = metadata.reads.length;
            yield* Effect.scoped(
                Effect.gen(function* () {
                    const r = yield* open;
                    yield* r.outbox.enqueue(request, { optimistic: true });
                    yield* verify(r, "first");
                })
            );
            expect(metadata.reads).toHaveLength(reads);

            // The metadata connection recovers while dispatch remains offline.
            yield* networkLinks.set(links(true, false));
            yield* Effect.scoped(
                Effect.gen(function* () {
                    const r = yield* open;
                    yield* verify(r, "first");
                    yield* metadata.edit(after);
                    yield* r.definition.changes.pipe(
                        Stream.filter((ir) =>
                            equalValues(ir.actionTypes[0]?.prediction, after.actionTypes[0]!.prediction)
                        ),
                        Stream.runHead,
                        Effect.timeout("3 seconds")
                    );
                    yield* verify(r, "second");
                    expect(yield* r.get("Item", "first")).toBeUndefined();
                    expect([...metadata.predictions.values()]).toEqual([
                        before.actionTypes[0]!.prediction,
                        after.actionTypes[0]!.prediction,
                    ]);
                })
            );
            yield* networkLinks.set(links(false, false));
            const updated = metadata.reads.length;
            yield* Effect.scoped(
                Effect.gen(function* () {
                    const r = yield* open;
                    yield* verify(r, "second");
                    // A prediction changes the overlay only. Dispatch the original
                    // invocation once and retire the overlay on confirmation.
                    yield* networkLinks.set(links(false, true));
                    yield* r.outbox.wait(request.id).pipe(Effect.timeout("3 seconds"));
                    expect(sent).toEqual([request.id]);
                    expect(yield* r.outbox.entries).toEqual([]);
                    expect(yield* r.get("Item", "second")).toBeUndefined();
                })
            );
            expect(metadata.reads).toHaveLength(updated);
        }).pipe(Effect.scoped, Effect.provide(Platform.layer(MemoryRuntime.layer)))
    );
});

test("a SchemaMismatch from the data backend revalidates the metadata", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const metadata = yield* editableMetadata(v1);
                // No watch: only the mismatch can tell the replica the metadata changed.
                const meta = { ...metadata.backend, watch: undefined };
                let provider = v1;
                const runtime = yield* (yield* Platform).acquire({
                    owner: "anonymous",
                    namespace: "mismatch",
                });
                const replica = yield* makeReplica({
                    definition: { kind: "dynamic", meta },
                    backend: (ir) =>
                        Effect.sync(() => {
                            const backend = dataBackend(ir);
                            return {
                                ...backend,
                                execute: (requestDocument, requestSettings) => {
                                    if (requestSettings?.coverage)
                                        return coverageSelection(requestDocument, requestSettings).pipe(
                                            Effect.flatMap((subset) => {
                                                return ir === provider || itemProperties(ir).includes("label")
                                                    ? readObjects(backend, subset)
                                                    : Effect.fail(
                                                          new BackendError({
                                                              operation: "loadSubset",
                                                              kind: "SchemaMismatch",
                                                              retryable: false,
                                                              message: "Item changed.",
                                                          })
                                                      );
                                            }),
                                            Effect.map((snapshot) => objectResult(snapshot))
                                        );
                                    return backend.execute(requestDocument, requestSettings);
                                },
                            };
                        }),
                    demand: { refresh: { pollIntervalMs: false } },
                    onDefinitionChange: "reset",
                }).pipe(Effect.provideService(Runtime, runtime));
                provider = { ...v1, objectTypes: [type("Item", [label]), type("Other")] };
                yield* metadata.edit(provider);
                const item = { from: { source: { objectType: "Item" }, binding: "item" } };
                expect(
                    yield* Effect.result(
                        Effect.scoped(replica.demand.acquire(item, { resultType: "complete" }))
                    )
                ).toMatchObject({ _tag: "Failure", failure: { kind: "SchemaMismatch" } });
                yield* replica.definition.changes.pipe(
                    Stream.filter((ir) => itemProperties(ir).includes("label")),
                    Stream.runHead
                );
                expect(itemProperties(replica.ir)).toEqual(["id", "label"]);
            }).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
        )
    );
});

test("an edit whose metadata arrives in parts reopens the replica once, under all of it", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const metadata = yield* editableMetadata(v1, { slow: "ValueType" });
                const runtime = yield* (yield* Platform).acquire({ owner: "anonymous", namespace: "parts" });
                const replica = yield* makeReplica({
                    definition: {
                        kind: "dynamic",
                        meta: metadata.backend,
                        select: { objectTypeNames: ["Item"] },
                    },
                    backend: (ir) => Effect.sync(() => dataBackend(ir)),
                    onDefinitionChange: "reset",
                }).pipe(Effect.provideService(Runtime, runtime));
                const seen = yield* SubscriptionRef.make<OntologyIR[]>([]);
                yield* replica.definition.changes.pipe(
                    Stream.runForEach((ir) => SubscriptionRef.update(seen, (all) => [...all, ir])),
                    Effect.forkScoped
                );
                // Item gains a property of a new named value type, whose row reloads later.
                const status = {
                    name: "status",
                    displayName: "Status",
                    type: Type.reference({ name: "Status" }),
                };
                yield* metadata.edit({
                    ...v1,
                    types: [{ name: "Status", type: Type.string({}) }],
                    objectTypes: [type("Item", [status]), type("Other")],
                });
                // Promptly: reading before the value type arrives would fail and wait for a retry.
                const reopened = yield* SubscriptionRef.changes(seen).pipe(
                    Stream.filter((all) => all.length >= 2),
                    Stream.runHead,
                    Effect.timeout("2 seconds")
                );
                expect(reopened._tag).toBe("Some");
                expect(itemProperties(replica.ir)).toEqual(["id", "status"]);
                expect((yield* replica.status.get).definition?.error).toBeUndefined();
                expect(replica.ir.types.map((valueType) => valueType.name)).toEqual(["Status"]);
                // Give a second reopen time to happen, then check there was none.
                yield* Effect.sleep("500 millis");
                expect((yield* SubscriptionRef.get(seen)).length).toBe(2);
            }).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
        )
    );
});

test("a one-shot replica reads its definition under the same freshness rules as its data", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const metadata = yield* editableMetadata(v1);
            const runtime = yield* (yield* Platform).acquire({ owner: "anonymous", namespace: "one-shot" });
            const open = (maxCoverageAgeMs: number) =>
                Effect.scoped(
                    Effect.map(
                        makeReplica({
                            definition: {
                                kind: "dynamic",
                                meta: metadata.backend,
                                select: { objectTypeNames: ["Item"] },
                            },
                            backend: (ir) => Effect.sync(() => dataBackend(ir)),
                            live: false,
                            demand: { refresh: { maxCoverageAgeMs } },
                            onDefinitionChange: "reset",
                        }).pipe(Effect.provideService(Runtime, runtime)),
                        (replica) => itemProperties(replica.ir)
                    )
                );
            expect(yield* open(60_000)).toEqual(["id"]);
            yield* metadata.edit({ ...v1, objectTypes: [type("Item", [label]), type("Other")] });
            // Recent metadata is current enough; metadata older than the coverage age is read again.
            expect(yield* open(60_000)).toEqual(["id"]);
            expect(yield* open(0)).toEqual(["id", "label"]);
        }).pipe(Effect.scoped, Effect.provide(Platform.layer(MemoryRuntime.layer)))
    );
});

test("a dynamic definition that never synced says why it cannot load", async () => {
    const monitor = (status: "needs-auth" | "active") => ({
        state: { status } as const,
        changes: Stream.make({ status } as const),
    });
    await Effect.runPromise(
        Effect.gen(function* () {
            const metadata = yield* editableMetadata(v1);
            const runtime = yield* (yield* Platform).acquire({ owner: "anonymous", namespace: "signed-out" });
            // A signed-out account cannot sync, and nothing was cached before: report the sign-in,
            // not malformed metadata.
            const failure = yield* makeReplica({
                definition: { kind: "dynamic", meta: metadata.backend },
                backend: (ir) => Effect.sync(() => dataBackend(ir)),
                onDefinitionChange: "reset",
                authentication: monitor("needs-auth"),
            }).pipe(Effect.provideService(Runtime, runtime), Effect.scoped, Effect.flip);
            expect(failure).toMatchObject({ kind: "Unauthenticated", operation: "metadata.read" });
            expect(metadata.reads).toEqual([]);
        }).pipe(Effect.scoped, Effect.provide(Platform.layer(MemoryRuntime.layer)))
    );
});

test("a definition source that dies fails the open instead of leaving it waiting", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const metadata = yield* editableMetadata(v1);
            const runtime = yield* (yield* Platform).acquire({ owner: "anonymous", namespace: "defect" });
            const failure = yield* makeReplica({
                definition: {
                    kind: "dynamic",
                    meta: metadata.backend,
                    // A malformed selection makes reading the definition throw rather than fail.
                    select: {
                        get objectTypeNames(): string[] {
                            throw new Error("Unexpected.");
                        },
                    },
                },
                backend: (ir) => Effect.sync(() => dataBackend(ir)),
                onDefinitionChange: "reset",
            }).pipe(
                Effect.provideService(Runtime, runtime),
                Effect.scoped,
                Effect.flip,
                Effect.timeout("3 seconds")
            );
            expect(failure).toMatchObject({ _tag: "BackendError" });
        }).pipe(Effect.scoped, Effect.provide(Platform.layer(MemoryRuntime.layer)))
    );
});

test("an unchanged definition is read once, and read again when its metadata changes", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const metadata = yield* editableMetadata(v1);
            const meta = yield* makeStorageReplica({
                ir: metaOntology,
                backend: metadata.backend,
                namespace: "meta",
                live: true,
                onDefinitionChange: "reset",
                tables: yield* MemoryTables.make(),
                network: alwaysOnlineConnectivity,
            });
            const followed = yield* followMetaReplica(meta);
            const reads = yield* SubscriptionRef.make<OntologyIR[]>([]);
            yield* followed.changes.pipe(
                Stream.runForEach((ir) => SubscriptionRef.update(reads, (all) => [...all, ir])),
                Effect.forkScoped
            );
            const atLeast = (count: number) =>
                SubscriptionRef.changes(reads).pipe(
                    Stream.filter((all) => all.length >= count),
                    Stream.runHead,
                    Effect.timeout("5 seconds")
                );
            yield* atLeast(1);
            // Reading installs every metadata type, which advances the replica's revision while the
            // read is under way: that alone is no change to read again.
            yield* Effect.sleep("300 millis");
            expect((yield* SubscriptionRef.get(reads)).map(names)).toEqual([["Item", "Other"]]);

            yield* metadata.edit({ ...v1, objectTypes: [type("Item", [label]), type("Other")] });
            yield* atLeast(2);
            expect((yield* SubscriptionRef.get(reads)).map(itemProperties)).toEqual([
                ["id"],
                ["id", "label"],
            ]);
        }).pipe(Effect.scoped)
    );
});
