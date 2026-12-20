import { useEffect, useId, useMemo } from "react";
import { registerQueryConsumer, type DemandOwner } from "./registry.js";

/** Injected by the development-only Vite plugin. IDs distinguish mounted instances. */
export function useDemandOwner(name: string, source: string): DemandOwner {
    const id = useId();
    return useMemo(() => ({ id, name, source }), [id, name, source]);
}
/** Preserve the hook's result and query identity; register only committed consumers. */
export function useDemandQuery<A extends object>(owner: DemandOwner, result: A): A {
    const collection =
        "collection" in result && typeof result.collection === "object"
            ? result.collection
            : "status" in result && result.status === "ready"
              ? result
              : undefined;
    useEffect(() => (collection ? registerQueryConsumer(owner, collection) : undefined), [owner, collection]);
    return result;
}

/** Singular fragments return their selected value, including an absent row. */
export function useDemandFragment<A>(owner: DemandOwner, result: A, collection: object): A {
    useEffect(() => registerQueryConsumer(owner, collection), [owner, collection]);
    return result;
}
