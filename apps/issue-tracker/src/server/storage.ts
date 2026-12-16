import { mkdirSync } from "node:fs";
import { makeBetterAuthStorage } from "@party-stack/better-auth/storage";
import { makeOwnedBackend } from "@party-stack/ontology-backend/owned";
import { Runtime, RuntimePartition } from "@party-stack/runtime";
import * as SQLite from "@party-stack/sql-ontology-storage/sqlite";
import Database from "better-sqlite3";
import { Context, Effect, Layer, ManagedRuntime } from "effect";
import { serverOntology, authModels } from "./ontology";

const acquirePersistence = Effect.gen(function* () {
    const database = yield* Effect.acquireRelease(
        Effect.sync(() => {
            mkdirSync("temp", { recursive: true });
            return new Database("temp/issue-tracker.sqlite");
        }),
        (database) => Effect.sync(() => database.close())
    );
    const namespace = "issue-tracker-auth-backed-user-id-v1";
    const native = yield* SQLite.makeStorage(database, {
        namespace,
        attachmentBytesRetentionMode: "authoritative",
    });
    const runtime = yield* Runtime.make({ tables: native.tables, blobBytes: native.bytes }).pipe(
        Effect.provideService(RuntimePartition, { owner: "server", namespace })
    );
    const backend = yield* makeOwnedBackend({
        namespace,
        ir: serverOntology,
        blobs: native.blobs,
    }).pipe(Effect.provideService(Runtime, runtime));
    yield* runtime.scheduler.start;
    const adapter = yield* makeBetterAuthStorage({ storage: backend.storage, models: authModels });
    return { adapter, storage: backend.storage, backend, namespace, native };
});
class ServerPersistence extends Context.Service<
    ServerPersistence,
    Effect.Success<typeof acquirePersistence>
>()("issue-tracker/ServerPersistence") {}
const persistence = ManagedRuntime.make(Layer.effect(ServerPersistence, acquirePersistence));
if (import.meta.hot) import.meta.hot.dispose(() => persistence.dispose());
export const serverStorage = await persistence.runPromise(ServerPersistence);
