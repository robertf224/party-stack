import { Effect } from "effect";
import { makeOwnedBackend } from "./owned.js";
import type { OwnedBackendOptions } from "./owned.js";
import type { BlobStorageService } from "@party-stack/ontology-storage/blobs";

export interface StorageBackendOptions extends OwnedBackendOptions {
    readonly blobs: BlobStorageService;
}

/**
 * An owned backend with attachment storage.
 * @deprecated Use `makeOwnedBackend`, which stores attachments when given `blobs`, or
 * `makeRuntimeBackend` on a host `Runtime`.
 */
export const makeStorageBackend = Effect.fnUntraced(function* (options: StorageBackendOptions) {
    return { ...(yield* makeOwnedBackend(options)), blobs: options.blobs };
});

export { makeRuntimeBackend, type RuntimeBackendOptions } from "./owned.js";
