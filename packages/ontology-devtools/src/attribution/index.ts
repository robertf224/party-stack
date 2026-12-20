import { useEffect, useId, useMemo } from "react";
import { registerQueryConsumer, type DemandOwner } from "./registry.js";

/** Injected by the development-only Vite plugin. IDs distinguish mounted instances. */
export function useDemandOwner(name: string, source: string): DemandOwner {
    const id = useId();
    return useMemo(() => ({ id, name, source }), [id, name, source]);
}
/** Preserve the hook's result and query identity; register only committed consumers. */
export function useDemandQuery<A extends object>(owner: DemandOwner, result: A): A {
    const ready = "status" in result && result.status === "ready" ? result : undefined;
    useEffect(() => (ready ? registerQueryConsumer(owner, ready) : undefined), [owner, ready]);
    return result;
}

/** Record a committed fragment by reference. Reading a plain props descriptor
 * avoids calling getters on behalf of instrumentation. */
export function useDemandFragment(owner: DemandOwner, input: unknown, property?: string) {
    const value: unknown =
        property === undefined || input == null
            ? input
            : Object.getOwnPropertyDescriptor(input, property)?.value;
    useEffect(
        () =>
            value !== null && typeof value === "object"
                ? registerQueryConsumer(owner, value, "fragment")
                : undefined,
        [owner, value]
    );
}
