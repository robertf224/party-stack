import { dependencyLayers } from "@party-stack/ontology-storage/module";
import type { ActionCapability, ActionRequest } from "@party-stack/ontology-backend";
import type { PendingAction } from "@party-stack/ontology-backend/protocol";

/** First resolve any admitted attempt whose result may have been lost,
 * then reconcile every saved receipt. An earlier sibling that was rejected
 * prevents new work, but cannot abandon another action already in flight. */
export function nextDispatch(entries: readonly PendingAction[]) {
    return entries.find(unresolvedDispatch) ?? entries.find((a) => a.receipt) ?? entries[0];
}

export function unresolvedDispatch(action: PendingAction) {
    return action.state === "sending" || (action.state === "queued" && action.failureOutcome === "unknown");
}

/** Derive the provider's complete conflict set from the actual submission,
 * never from its local prediction. No proof or missing keys means a barrier. */
export function conflictKeys(capability: ActionCapability | undefined, request: ActionRequest) {
    if (!capability?.supportsIdempotency || !capability.conflictKeys?.length) return;
    const keys = new Set<string>();
    for (const { objectType, parameter } of capability.conflictKeys) {
        const input = Object.hasOwn(request.parameters, parameter)
            ? request.parameters[parameter]
            : undefined;
        const values = Array.isArray(input) ? input : [input];
        if (!values.length) return;
        for (const key of values) {
            if (typeof key !== "string" && (typeof key !== "number" || !Number.isFinite(key))) return;
            keys.add(JSON.stringify([objectType, key]));
        }
    }
    return keys;
}

/** Preserve order for each key, including transitively through an action
 * touching multiple keys. A,B → B,C → C must never admit C beside A,B. */
export function independentActions(keys: ReadonlyMap<string, ReadonlySet<string>>, limit: number) {
    const latest = new Map<string, string>();
    const ready = dependencyLayers(keys, (access, id) => {
        const depends = new Set<string>();
        for (const object of access) {
            const previous = latest.get(object);
            if (previous !== undefined) depends.add(previous);
            latest.set(object, id);
        }
        return depends;
    });
    return ready[0]?.slice(0, limit) ?? [];
}
