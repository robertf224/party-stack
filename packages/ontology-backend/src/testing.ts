import { MemoryBlobBytesStore, Runtime, RuntimePartition } from "@party-stack/runtime";
import { Effect } from "effect";
import { makeOwnedBackend, type OwnedBackendOptions } from "./owned.js";
import type { EncryptionKeyringService } from "@party-stack/ontology-storage/encrypted";
import type { TablesService } from "@party-stack/ontology-storage/tables";

export interface OwnedFixtureOptions extends OwnedBackendOptions {
    readonly tables: TablesService;
    readonly namespace: string;
    readonly encryptionKeyring?: EncryptionKeyringService;
}

/** Isolated test host over the supplied test database. Bytes are in memory
 * unless the fixture already has an attachment store. */
export const ownedFixture = Effect.fnUntraced(function* ({
    tables,
    encryptionKeyring,
    ...options
}: OwnedFixtureOptions) {
    const runtime = yield* Runtime.make({
        tables,
        encryptionKeyring,
        blobBytes: new MemoryBlobBytesStore(),
    }).pipe(Effect.provideService(RuntimePartition, { owner: "fixture", namespace: options.namespace }));
    const backend = yield* makeOwnedBackend(options).pipe(Effect.provideService(Runtime, runtime));
    yield* runtime.scheduler.start.pipe(Effect.orDie);
    return backend;
});

export { seedOntology, SeedDescription } from "./seed.js";
