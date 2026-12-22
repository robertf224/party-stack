import { DatabaseSync } from "node:sqlite";
import * as BrowserWorkerRunner from "@effect/platform-browser/BrowserWorkerRunner";
import { makeOwnedBackend } from "@party-stack/ontology-backend/owned";
import { makeOntologyServer } from "@party-stack/ontology-server";
import { serveOntologyWorker } from "@party-stack/ontology-server/rpc/worker";
import { Type, type OntologyIR } from "@party-stack/ontology-spec";
import { queryBuilder } from "@party-stack/ontology-spec/query";
import { makeBlobStorage, type BlobStorageService } from "@party-stack/ontology-storage/blobs";
import { MemoryRuntime, Runtime, RuntimePartition, Runtimes } from "@party-stack/runtime";
import { makeStorage, type SQLiteDatabase } from "@party-stack/sql-ontology-storage/sqlite";
import { Effect, Exit, Layer, Scope } from "effect";
import { expect, test } from "vite-plus/test";
import { createOntologyServerClient } from "./client.js";
import { createOntologyReplica } from "./live/OntologyReplica.js";
import { workerClient } from "./worker.js";
import type { OntologyDefinition } from "@party-stack/ontology-spec";

const record = (name: string) => ({
    name,
    displayName: name,
    pluralDisplayName: name,
    primaryKey: "id",
    properties: [
        { name: "id", displayName: "ID", type: Type.string({}) },
        { name: "label", displayName: "Label", type: Type.string({}) },
    ],
});
const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    functions: [],
    actionTypes: [],
    context: {
        type: Type.struct({ fields: [{ name: "userId", displayName: "User ID", type: Type.string({}) }] }),
        partition: [["userId"]],
    },
    objectTypes: [record("Preference"), record("Workspace")],
};

type Storage = {
    readonly bytes: Runtime["Service"]["bytes"];
    readonly tables: Runtime["Service"]["tables"];
    readonly blobs: BlobStorageService;
};
const memoryStorage = (runtime: Runtime["Service"]) =>
    makeBlobStorage({
        namespace: runtime.namespace,
        tables: runtime.tables,
        bytes: runtime.bytes,
        attachmentBytesRetentionMode: "authoritative",
    }).pipe(Effect.map((blobs): Storage => ({ tables: runtime.tables, bytes: runtime.bytes, blobs })));
/** Device storage: SQLite through the same bridge a native database uses. */
const sqliteStorage = (db: DatabaseSync) =>
    makeStorage(
        {
            prepare: (query) => db.prepare(query) as unknown as ReturnType<SQLiteDatabase["prepare"]>,
            exec: (query) => db.exec(query),
        },
        { namespace: "local", attachmentBytesRetentionMode: "authoritative" }
    );

const openServer = (storage: Effect.Effect<Storage, unknown, Scope.Scope>, seed: boolean) =>
    Effect.gen(function* () {
        const { tables, blobs, bytes } = yield* storage;
        const runtime = yield* Runtime.make({ tables, blobBytes: bytes }).pipe(
            Effect.provideService(RuntimePartition, { owner: "test", namespace: "local" })
        );
        const backend = yield* makeOwnedBackend({ ir, blobs }).pipe(Effect.provideService(Runtime, runtime));
        yield* runtime.scheduler.start;
        if (seed)
            yield* backend.storage.transaction((tx) => tx.put("Preference", { id: "theme", label: "dark" }));
        return yield* makeOntologyServer({
            enableRealtime: true,
            routes: {
                "accounts/:connectionId/:target": {
                    dangerouslyAllowInternalAccess: true,
                    open: () =>
                        Effect.succeed({
                            kind: "owned" as const,
                            ir,
                            backend,
                            context: { userId: "user-1" },
                        }),
                },
            },
        });
    });

/** A port pair like a native worker bridge: each message is copied through JSON and arrives
 * `latencyMs` later. */
const bridgedPorts = (latencyMs: number) => {
    const make = () => {
        let peer: EventTarget | undefined;
        let closed = false;
        const port = Object.assign(new EventTarget(), {
            postMessage(message: unknown) {
                if (closed) return;
                const json = JSON.stringify(message);
                setTimeout(
                    () => peer!.dispatchEvent(new MessageEvent("message", { data: JSON.parse(json) })),
                    latencyMs
                );
            },
            start() {},
            close() {
                closed = true;
            },
        });
        return { port, connect: (other: EventTarget) => (peer = other) };
    };
    const [one, two] = [make(), make()];
    one.connect(two.port);
    two.connect(one.port);
    return { port1: one.port as unknown as MessagePort, port2: two.port as unknown as MessagePort };
};

const readThroughWorker = async (
    storage: Effect.Effect<Storage, unknown, Scope.Scope>,
    seed: boolean,
    latencyMs?: number
) => {
    const channel = latencyMs === undefined ? new MessageChannel() : bridgedPorts(latencyMs);
    const serverScope = Effect.runSync(Scope.make());
    await Effect.runPromise(
        Scope.provide(
            serveOntologyWorker(openServer(storage, seed)).pipe(
                Effect.provide(BrowserWorkerRunner.layerMessagePort(channel.port1))
            ),
            serverScope
        )
    );
    const client = await createOntologyServerClient(workerClient(() => channel.port2));
    try {
        const view = await createOntologyReplica({ client, ontology: "accounts/one/local" });
        try {
            // The first delivery carries an empty view; the app's queries arrive after it.
            await new Promise((resolve) => setTimeout(resolve, 300));
            const read = Promise.all([
                view.query(queryBuilder<OntologyDefinition>().from({ row: "Preference" }), {
                    readFrom: "replica",
                }),
                view.query(queryBuilder<OntologyDefinition>().from({ row: "Workspace" }), {
                    readFrom: "replica",
                }),
            ]);
            const timeout = new Promise<never>((_, reject) =>
                setTimeout(() => reject(new Error("reads hung")), 4_000)
            );
            return await Promise.race([read, timeout]);
        } finally {
            await view.cleanup?.();
        }
    } finally {
        await client.cleanup();
        await Effect.runPromise(Scope.close(serverScope, Exit.void));
        channel.port1.close();
        channel.port2.close();
    }
};

test("a UI child over a worker port reads an owned route with a context partition, including after the device server restarts", async () => {
    const platformScope = Effect.runSync(Scope.make());
    try {
        const runtime = await Effect.runPromise(
            Scope.provide(
                Effect.gen(function* () {
                    const platform = yield* Layer.build(Runtimes.layer(MemoryRuntime.layer));
                    return yield* Effect.flatMap(Runtimes, (runtimes) =>
                        runtimes.acquire({ owner: "user-1", namespace: "local" })
                    ).pipe(Effect.provideContext(platform));
                }),
                platformScope
            )
        );
        for (const [seed, latencyMs] of [
            [true, undefined],
            [false, undefined],
            [false, 0],
            [false, 20],
        ] as const) {
            const [preferences, workspaces] = await readThroughWorker(
                memoryStorage(runtime),
                seed,
                latencyMs
            );
            expect(preferences).toMatchObject([{ id: "theme", label: "dark" }]);
            expect(workspaces).toEqual([]);
        }
    } finally {
        await Effect.runPromise(Scope.close(platformScope, Exit.void));
    }
});

test("a UI child over a worker port reads an owned route stored in SQLite, including after the device server restarts", async () => {
    const db = new DatabaseSync(":memory:");
    try {
        for (const [seed, latencyMs] of [
            [true, undefined],
            [false, 20],
        ] as const) {
            const [preferences, workspaces] = await readThroughWorker(sqliteStorage(db), seed, latencyMs);
            expect(preferences).toMatchObject([{ id: "theme", label: "dark" }]);
            expect(workspaces).toEqual([]);
        }
    } finally {
        db.close();
    }
});
