import { MemoryBlobBytesStore, Runtime, RuntimePartition } from "@party-stack/runtime";
import { Effect } from "effect";
import {
    makeOwnedBackend,
    deploy,
    type DeployOptions,
    prepareOwnedUpgrade,
    type OwnedBackendOptions,
    type OwnedModuleOptions,
    type OwnedUpgradeOptions,
} from "./owned.js";
import type { ModuleRelease } from "@party-stack/ontology-spec";
import type { EncryptionKeyringService } from "@party-stack/ontology-storage/encrypted";
import type { TablesService } from "@party-stack/ontology-storage/tables";

interface Fixture {
    readonly tables: TablesService;
    readonly namespace: string;
    readonly encryptionKeyring?: EncryptionKeyringService;
}

export type OwnedFixtureOptions = (OwnedBackendOptions | OwnedModuleOptions) & Fixture;

const host = ({ tables, encryptionKeyring, namespace }: Fixture) =>
    Runtime.make({
        tables,
        encryptionKeyring,
        blobBytes: new MemoryBlobBytesStore(),
    }).pipe(Effect.provideService(RuntimePartition, { owner: "fixture", namespace }));

export const upgradeFixture = Effect.fnUntraced(function* (options: OwnedUpgradeOptions & Fixture) {
    const runtime = yield* host(options);
    return yield* prepareOwnedUpgrade(options).pipe(Effect.provideService(Runtime, runtime));
});

/** Isolated test host over the supplied test database. Bytes are in memory
 * unless the fixture already has an attachment store. */
export const ownedFixture = Effect.fnUntraced(function* (options: OwnedFixtureOptions) {
    const runtime = yield* host(options);
    const backend = yield* makeOwnedBackend(options).pipe(Effect.provideService(Runtime, runtime));
    yield* runtime.scheduler.start.pipe(Effect.orDie);
    return backend;
});

export const deployFixture = Effect.fnUntraced(function* (
    bundle: ModuleRelease,
    options: DeployOptions & Fixture
) {
    const runtime = yield* host(options);
    return yield* deploy(bundle, options).pipe(Effect.provideService(Runtime, runtime));
});
