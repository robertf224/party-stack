import { Context, Effect } from "effect";
import { noNetworkLinks } from "./NetworkConnectivity.js";
import { RuntimeError } from "./RuntimeError.js";
import { RuntimePartition } from "./RuntimePartition.js";
import { makeScheduler } from "./scheduling.js";
import type { ResourceCapacity } from "./capacity.js";
import type { Geolocation } from "./Geolocation.js";
import type { Scheduling } from "./Job.js";
import type { RuntimeOptions, BrowserAuthentication, NetworkLinks } from "./types.js";
import type { BlobBytesService } from "@party-stack/ontology-storage/blobs";
import type { EncryptionKeyringService } from "@party-stack/ontology-storage/encrypted";
import type { TablesService } from "@party-stack/ontology-storage/tables";

export { RuntimeError };
/** Acquired platform capabilities and application-boundary bridges, owned by an Effect Scope. */
export interface RuntimeService extends Scheduling {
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
    readonly links: NetworkLinks;
    readonly bytes: BlobBytesService;
}
export class Runtime extends Context.Service<Runtime, RuntimeService>()("@party-stack/runtime/Runtime") {
    /** Construct the runtime in the caller's Scope; platform Layers own their resources. */
    static readonly make = Effect.fnUntraced(function* (adapter: RuntimeOptions) {
        const partition = yield* RuntimePartition;

        const scheduling =
            adapter.scheduling && "scheduler" in adapter.scheduling
                ? adapter.scheduling
                : yield* makeScheduler(adapter.tables, adapter.scheduling);
        const service = Runtime.of({
            ...partition,
            capacity: adapter.capacity,
            browserAuthentication: adapter.browserAuthentication,
            geolocation: adapter.geolocation,
            destroy: adapter.destroy ?? Effect.void,
            tables: adapter.tables,
            encryptionKeyring: adapter.encryptionKeyring,
            links: adapter.links ?? noNetworkLinks,
            bytes: adapter.blobBytes,
            scheduler: scheduling.scheduler,
            schedulerHost: scheduling.schedulerHost,
        });
        return service;
    });
}
