import { BackendError } from "@party-stack/ontology-backend";
import { exclusiveOwnerLiveness, type BlobBytesService } from "@party-stack/ontology-storage/blobs";
import { Table, type TablesService } from "@party-stack/ontology-storage/tables";
import * as SQLite from "@party-stack/sql-ontology-storage/sqlite";
import { Effect } from "effect";
import { durableObjectCapacity } from "./capacity.js";
import { createDurableObjectSQLiteDatabase, type DurableObjectSQLiteStorage } from "./sqlite.js";
export * from "./sqlite.js";
export { makeR2Bytes, r2BytesLayer, destroyDurableObjectOntologyStorage } from "./r2.js";
export type { R2BytesOptions } from "./r2.js";

export interface DurableObjectOntologyStorageOptions {
    /** Quota depends on the deployment plan; omitted quotas remain unknown. */
    readonly storageLimitBytes?: number;
    readonly storage: DurableObjectSQLiteStorage;
    readonly ontologyId: string;
    readonly namespace?: string;
    /** Defaults to the shared inline SQLite byte store. */
    readonly bytes?: BlobBytesService;
}

const identity = Table.make<{ ontologyId: string }>({ name: "party-stack:durable-object:ontology" });

/** Records which ontology an object hosts, and refuses a different one: one ontology per object. */
export const claimDurableObjectOntology = (tables: TablesService, ontologyId: string) =>
    tables.transaction((tx) =>
        Effect.gen(function* () {
            const previous = yield* tx.get(identity, "identity");
            if (previous && previous.ontologyId !== ontologyId)
                return yield* new BackendError({
                    operation: "ontology",
                    kind: "Conflict",
                    message:
                        "A Durable Object hosts one ontology; use a different object for another ontology.",
                    retryable: false,
                });
            if (!previous) yield* tx.put(identity, "identity", { ontologyId });
        })
    );

/** Shared SQL Tables/blob composition. Platform bridges add no action or GC implementation. */
export const makeDurableObjectOntologyStorage = Effect.fn("DurableObjectStorage.make")(function* (
    options: DurableObjectOntologyStorageOptions
) {
    const namespace = options.namespace ?? options.ontologyId;
    const storage = yield* SQLite.makeStorage(createDurableObjectSQLiteDatabase(options.storage), {
        namespace,
        bytes: options.bytes,
        attachmentBytesRetentionMode: "authoritative",
        ownerLiveness: exclusiveOwnerLiveness(options.storage),
    });
    yield* claimDurableObjectOntology(storage.tables, options.ontologyId);
    return {
        ...storage,
        capacity: durableObjectCapacity(options.storage, options.storageLimitBytes),
    };
});
