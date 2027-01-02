import {
    objectResult,
    coverageSelection,
    queryData,
    readObjects,
    liveQueryHandler,
} from "@party-stack/ontology-backend";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { ownedFixture } from "@party-stack/ontology-backend/testing";
import { Type, ObjectEdit, Expression, type OntologyIR } from "@party-stack/ontology-spec";
import { queryBuilder } from "@party-stack/ontology-spec/query";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { INTERNET, MemoryBlobBytesStore } from "@party-stack/runtime";
import { asPlatformLayer } from "@party-stack/runtime/testing";
import { defineRuntimeFixture, runtimeFixtureContext } from "@party-stack/runtime/testing";
import { Effect, Exit, Scope, Layer, Deferred } from "effect";
import { expect, test, vi, onTestFinished } from "vite-plus/test";
import { replicaController } from "../../../ontology-replica/lib/internal.js";
import { observe } from "../live/observe.test-support.js";
import { createOntologyReplica, makeOntologyView } from "../live/OntologyReplica.js";
import { makeReplicaHost } from "./host.js";
import type { OntologyBackendService } from "@party-stack/ontology-backend";
import type { OntologyDefinition } from "@party-stack/ontology-spec";

const openOwnedBackend = (options: Parameters<typeof ownedFixture>[0]) => {
    const owner = Effect.runSync(Scope.make());
    onTestFinished(() => Effect.runPromise(Scope.close(owner, Exit.void)));
    return Effect.runPromise(Scope.provide(ownedFixture(options), owner));
};

const ir: OntologyIR = {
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
                { name: "title", displayName: "Title", type: Type.string({}) },
            ],
        },
    ],
    actionTypes: [
        {
            name: "rename",
            displayName: "Rename",
            parameters: [
                { name: "note", displayName: "Note", type: Type.objectReference({ objectType: "Note" }) },
                { name: "title", displayName: "Title", type: Type.string({}) },
            ],
            program: {
                kind: "atomic",
                edits: [
                    ObjectEdit.updateObject({
                        object: { name: "note" },
                        values: [
                            { property: ["title"], value: Expression.inputReference({ name: "title" }) },
                        ],
                    }),
                ],
            },
        },
    ],
};

test.each([false, true])(
    "live queries publish optimistic edits before the server replies (inspect outbox: %s)",
    async (inspectOutbox) => {
        const entered = Effect.runSync(Deferred.make<void>());
        const release = Effect.runSync(Deferred.make<void>());
        const owned = await openOwnedBackend({
            namespace: "optimistic-publication",
            ir,
            tables: await Effect.runPromise(Memory.make()),
            mutators: {
                rename: (tx, request) =>
                    tx.put("Note", { id: request.parameters.note, title: request.parameters.title }),
            },
        });
        await Effect.runPromise(
            owned.storage.transaction((tx) => tx.put("Note", { id: "one", title: "Before" }))
        );
        const live = await createOntologyReplica({
            ir,
            backend: Effect.succeed({
                ...owned,
                applyAction: (request) =>
                    Deferred.succeed(entered, undefined).pipe(
                        Effect.andThen(Deferred.await(release)),
                        Effect.andThen(owned.applyAction(request))
                    ),
            }),
            writes: { defaultVisibility: "optimistic" },
        });
        const notes = queryBuilder<{
            objectTypes: { Note: { primaryKey: "id"; properties: { id: string; title: string } } };
            actionTypes: {};
            functions: {};
        }>()
            .from({ note: "Note" })
            .orderBy(({ note }) => note.title);
        const query = await observe(live.liveQuery(notes));
        try {
            expect(query()).toMatchObject([{ id: "one", title: "Before" }]);
            if (inspectOutbox) await observe(live.outbox.entries);
            let confirmed = false;
            const applying = live.actions.rename!({ note: "one", title: "Optimistic" }).then(() => {
                confirmed = true;
            });
            void applying.catch(() => undefined);
            await Effect.runPromise(Deferred.await(entered).pipe(Effect.timeout("2 seconds")));
            await vi.waitFor(() => expect(query()).toMatchObject([{ id: "one", title: "Optimistic" }]));
            expect(confirmed).toBe(false);
            await Effect.runPromise(Deferred.succeed(release, undefined));
            await applying;
            expect(query()).toMatchObject([{ id: "one", title: "Optimistic" }]);
        } finally {
            await Effect.runPromise(Deferred.succeed(release, undefined));
            query.stop();
            await live.cleanup();
        }
    }
);

test("OntologyReplica persists and restores offline projections, exposes local-only inspection, and records Effect spans", async () => {
    const local = await Effect.runPromise(Memory.make());
    const server = await Effect.runPromise(Memory.make());
    const backend = await openOwnedBackend({
        namespace: "server",
        ir,
        tables: server,
        mutators: {
            rename: (tx, invocation) =>
                tx.put("Note", { id: invocation.parameters.note, title: invocation.parameters.title }),
        },
    });
    await Effect.runPromise(
        backend.storage.transaction((tx) => tx.put("Note", { id: "one", title: "Before" }))
    );
    let online = true;
    const listeners = new Set<(value: boolean) => void>();
    const requests = vi.fn();
    const remote = <A, E, R>(operation: string, call: () => Effect.Effect<A, E, R>) =>
        Effect.suspend(() => {
            requests(operation);
            if (!online) throw new Error("Offline " + operation);
            return call();
        });
    const adapter = () =>
        Effect.succeed<OntologyBackendService>({
            ...backend,
            // The fixture stores the authority in memory, but this client
            // reaches it online. Owned backends otherwise live on-device.
            networks: [INTERNET],
            liveQuery: liveQueryHandler(backend.liveQuery, {
                acknowledge: backend.liveQuery?.acknowledge ?? {},
                open: (document, options) => remote("delivery", () => backend.liveQuery!(document, options)),
            }),
            execute: (requestDocument, requestSettings) => {
                if (requestSettings?.coverage)
                    return coverageSelection(requestDocument, requestSettings).pipe(
                        Effect.flatMap((subset) => {
                            const options = requestSettings;
                            return remote("scan", () => readObjects(backend, subset, options));
                        }),
                        Effect.map((snapshot) => objectResult(snapshot))
                    );
                return (() => {
                    const document = requestDocument;
                    const options = requestSettings;
                    return remote("query", () => queryData(backend, document, options));
                })().pipe(Effect.map((data) => ({ data })));
            },
            applyAction: (action) => remote("dispatch", () => backend.applyAction(action)),
            changes: {
                mode: "journal",
                pull: (query) => remote("pull", () => backend.changes!.pull(query)),
            },
        });
    const runtime = defineRuntimeFixture((owner, namespace) => {
        return {
            owner,
            namespace,

            tables: Effect.succeed(local),
            blobBytes: new MemoryBlobBytesStore(),
            connectivity: {
                get isConnected() {
                    return online;
                },
                subscribe: (cb: (value: boolean) => void) => {
                    listeners.add(cb);
                    return () => {
                        listeners.delete(cb);
                    };
                },
            },
        };
    });
    const settings = {
        ir,
        backend: adapter(),
        platform: asPlatformLayer(runtime),
        traceRecording: "buffer" as const,
        writes: { defaultVisibility: "optimistic" as const },
    };
    const first = await createOntologyReplica(settings);
    try {
        await first.query(queryBuilder<OntologyDefinition>().from({ note: "Note" }), { readFrom: "replica" });
        await vi.waitFor(async () =>
            expect((await Effect.runPromise(first.replica!.get("Note", "one")))?.title).toBe("Before")
        );
        online = false;
        for (const cb of listeners) cb(false);
        expect(await Effect.runPromise(first.replica.network.online)).toBe(false);
        const before = requests.mock.calls.length;
        expect(before).toBeGreaterThan(0);
        const action = first.actions.rename!({ note: "one", title: "Offline" });
        void action.catch(() => undefined);
        await vi.waitFor(async () =>
            expect((await Effect.runPromise(first.replica!.get("Note", "one")))?.title).toBe("Offline")
        );
        expect(requests.mock.calls.slice(before)).toEqual([]);
        await first.cleanup();
        const reopened = await createOntologyReplica(settings);
        try {
            expect(await Effect.runPromise(reopened.replica.network.online)).toBe(false);
            expect((await Effect.runPromise(reopened.replica!.get("Note", "one")))?.title).toBe("Offline");
            expect(requests.mock.calls.slice(before)).toEqual([]);
            expect(reopened.traces?.getSnapshot().some((trace) => trace.name === "Replica.rebase")).toBe(
                true
            );
            online = true;
            for (const cb of listeners) cb(true);
            expect(await Effect.runPromise(reopened.replica.network.online)).toBe(true);
            await vi.waitFor(async () =>
                expect(await Effect.runPromise(replicaController(reopened.replica!).pending)).toEqual([])
            );
            expect(requests).toHaveBeenCalledWith("dispatch");
            expect(
                (await Effect.runPromise(readObjects(backend, objectSubset("Note")))).rows[0]?.value.title
            ).toBe("Offline");
        } finally {
            await reopened.cleanup();
        }
    } finally {
        await first.cleanup();
    }
});

test("closing the owning Effect scope closes DbClient collections and replica fibers", async () => {
    const tables = await Effect.runPromise(Memory.make());
    const backend = await openOwnedBackend({ namespace: "lifetime-server", ir, tables, mutators: {} });
    const runtime = defineRuntimeFixture(() => ({
        owner: "user",
        namespace: "lifetime",
        tables: Effect.succeed(tables),

        blobBytes: new MemoryBlobBytesStore(),
        connectivity: { isConnected: false, subscribe: () => () => undefined },
    }))("user", "lifetime");
    const cleanupBackend = vi.fn();
    const scope = Effect.runSync(Scope.make());
    const services = await Effect.runPromise(
        Layer.buildWithScope(
            asPlatformLayer(() => runtime),
            scope
        )
    );
    const ontology = await Effect.runPromise(
        Scope.provide(
            makeOntologyView({
                ir,
                backend: Effect.acquireRelease(Effect.succeed(backend), () => Effect.sync(cleanupBackend)),
            }).pipe(Effect.provideContext(services)),
            scope
        )
    );
    await observe(ontology.outbox.entries);
    const notes = ontology.liveQuery(queryBuilder<OntologyDefinition>().from({ note: "Note" }), {
        readFrom: "local",
    });
    await observe(notes);
    await Effect.runPromise(Scope.close(scope, Exit.void));
    expect(notes.getSnapshot().status).toBe("loading");
    expect(ontology.outbox.entries.getSnapshot().status).toBe("loading");
    await expect(Effect.runPromise(replicaController(ontology.replica!).pending)).rejects.toMatchObject({
        kind: "InvalidRequest",
    });
    expect(cleanupBackend).toHaveBeenCalledOnce();
    await ontology.cleanup();
});

test("a scoped replica host runs without application collections and outlives individual reader sessions", async () => {
    const local = await Effect.runPromise(Memory.make());
    const server = await Effect.runPromise(Memory.make());
    const backend = await openOwnedBackend({ namespace: "host-server", ir, tables: server, mutators: {} });
    const released = vi.fn();
    const adapter = Effect.gen(function* () {
        yield* Effect.addFinalizer(() => Effect.sync(released));
        return {
            ...backend,
            attachments: {
                read: (value: import("@party-stack/ontology-spec/values").attachment) =>
                    Effect.promise(() => readAttachment(value)),
                metadata: () => Effect.succeed({ size: 12, type: "" }),
            },
        };
    });
    const readAttachment = vi.fn((_value: import("@party-stack/ontology-spec/values").attachment) =>
        Promise.resolve(new Blob(["remote bytes"]))
    );
    const runtime = defineRuntimeFixture(() => ({
        owner: "user",
        namespace: "scoped-host",
        tables: Effect.succeed(local),

        blobBytes: new MemoryBlobBytesStore(),
        connectivity: { isConnected: false, subscribe: () => () => undefined },
    }))("user", "scoped-host");
    const managed = runtimeFixtureContext(runtime).runtime;
    const owner = Effect.runSync(Scope.make());
    const firstSession = Effect.runSync(Scope.make());
    const secondSession = Effect.runSync(Scope.make());
    try {
        const host = await managed.runPromise(
            Scope.provide(
                Effect.flatMap(adapter, (backend) => makeReplicaHost({ ir, context: {}, backend })),
                owner
            )
        );
        await Effect.runPromise(
            Scope.provide(replicaController(host.replica).retainLocal("Note"), firstSession)
        );
        await Effect.runPromise(
            Scope.provide(replicaController(host.replica).retainLocal("Note"), secondSession)
        );
        await Effect.runPromise(Scope.close(firstSession, Exit.void));
        expect(await Effect.runPromise(replicaController(host.replica).pending)).toEqual([]);
        expect(released).not.toHaveBeenCalled();
        const created = await Effect.runPromise(
            host.replica.attachments.create(new Blob(["local bytes"]), { id: "local-attachment" })
        );
        expect(
            await (await Effect.runPromise(host.replica.attachments.blob(created.attachment))).text()
        ).toBe("local bytes");
        const source = { objectType: "Note", primaryKey: "one", property: "file" };
        expect(
            await (
                await Effect.runPromise(host.replica.attachments.blob({ id: "remote-attachment", source }))
            ).text()
        ).toBe("remote bytes");
        expect(readAttachment).toHaveBeenCalledWith({ id: "remote-attachment", source });
        await Effect.runPromise(Scope.close(secondSession, Exit.void));
        expect(await Effect.runPromise(replicaController(host.replica).pending)).toEqual([]);
        await Effect.runPromise(Scope.close(owner, Exit.void));
        expect(released).toHaveBeenCalledOnce();
        await expect(Effect.runPromise(host.replica.attachments.blob({ id: "local" }))).rejects.toThrow(
            "closed"
        );
        await expect(Effect.runPromise(replicaController(host.replica).pending)).rejects.toMatchObject({
            kind: "InvalidRequest",
        });
    } finally {
        await Effect.runPromise(Scope.close(firstSession, Exit.void));
        await Effect.runPromise(Scope.close(secondSession, Exit.void));
        await Effect.runPromise(Scope.close(owner, Exit.void));
        await runtime.cleanup?.();
    }
});
