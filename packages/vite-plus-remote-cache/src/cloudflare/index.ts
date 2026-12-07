import { Layer } from "effect";
import { CacheIndex, ObjectStore } from "../Storage.js";
import { makeDurableCacheIndex, type IndexObjectMethods } from "./IndexObject.js";
import { makeR2ObjectStore } from "./R2ObjectStore.js";
import type { R2Bucket } from "@cloudflare/workers-types";

export {
    COLLECT_INTERVAL_MS,
    durableObjectDriver,
    makeDurableCacheIndex,
    makeIndexObject,
} from "./IndexObject.js";
export type { IndexObjectMethods, IndexObjectState, WireLookup, WirePublication } from "./IndexObject.js";
export { makeR2ObjectStore, PART_SIZE } from "./R2ObjectStore.js";

/** Storage on Cloudflare: objects in `bucket`, each project's index in its Durable Object. */
export const layer = (options: {
    readonly bucket: R2Bucket;
    readonly index: (project: string) => IndexObjectMethods;
}) =>
    Layer.mergeAll(
        Layer.succeed(ObjectStore, makeR2ObjectStore(options.bucket)),
        Layer.succeed(CacheIndex, makeDurableCacheIndex(options.index))
    );
