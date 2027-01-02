import { createContext } from "react";
import { AttachmentPromiseCache } from "./attachmentPromiseCache.js";
import { QueryResources } from "./queryResources.js";

export const AttachmentResourcesContext = createContext<AttachmentPromiseCache | undefined>(undefined);

export function makeViewResources() {
    const cache = new AttachmentPromiseCache();
    const queries = new QueryResources();
    return {
        cache,
        queries,
        cleanup: async () => {
            queries.dispose();
            await cache.dispose();
        },
    };
}
