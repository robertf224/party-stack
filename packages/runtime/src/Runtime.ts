import { Context, Effect } from "effect";
import { noNetworkLinks } from "./NetworkConnectivity.js";
import { RuntimeError } from "./RuntimeError.js";
import { RuntimePartition } from "./RuntimePartition.js";
import { makeScheduler } from "./scheduling.js";
import type { ResourceCapacity } from "./capacity.js";
import type { Geolocation } from "./Geolocation.js";
import type { SchedulerService } from "./Scheduler.js";
import type { RuntimeOptions, BrowserAuthentication, NetworkLinks } from "./types.js";
import type { BlobBytesService } from "@party-stack/ontology-storage/blobs";
import type { EncryptionKeyringService } from "@party-stack/ontology-storage/encrypted";
import type { TablesService } from "@party-stack/ontology-storage/tables";

export { RuntimeError };
/** Acquired platform capabilities and application-boundary bridges, owned by an Effect Scope. */
export interface RuntimeService {
    readonly scheduler: SchedulerService;
    readonly capacity?: ResourceCapacity;
    /** Context-derived partition key; identity selection uses Connect's userId separately. */
    readonly owner: string;
    readonly namespace: string;
    readonly browserAuthentication?: BrowserAuthentication;
    /** Device location; absent where the platform has none (for example Node). */
    readonly geolocation?: Geolocation;
    readonly destroy: Effect.Effect<void, RuntimeError>;
    readonly tables: TablesService;
    readonly encryptionKeyring?: EncryptionKeyringService;
    /** The device's links (Wi-Fi, cellular, ...) and the networks they reach. */
    readonly networkLinks: NetworkLinks;
    readonly bytes: BlobBytesService;
}
export class Runtime extends Context.Service<Runtime, RuntimeService>()("@party-stack/runtime/Runtime") {
    /** Construct the runtime in the caller's Scope; platform Layers own their resources. */
    static readonly make = Effect.fnUntraced(function* (adapter: RuntimeOptions) {
        const partition = yield* RuntimePartition;

        const service = Runtime.of({
            ...partition,
            capacity: adapter.capacity,
            browserAuthentication: adapter.browserAuthentication,
            geolocation: adapter.geolocation,
            destroy: adapter.destroy ?? Effect.void,
            tables: adapter.tables,
            encryptionKeyring: adapter.encryptionKeyring,
            networkLinks: adapter.networkLinks ?? noNetworkLinks,
            bytes: adapter.blobBytes,
            scheduler: yield* makeScheduler(adapter.tables, adapter.alarm),
        });
        return service;
    });
}
