import { dependencyLayers } from "@party-stack/ontology-storage/module";
import type { ActionCapability, ActionRequest } from "@party-stack/ontology-backend";
import type { PendingAction } from "@party-stack/ontology-backend/protocol";
import type { Key } from "@party-stack/ontology-storage";

/** First resolve any admitted attempt whose result may have been lost,
 * then reconcile every saved receipt. An earlier sibling that was rejected
 * prevents new work, but cannot abandon another action already in flight. */
export function nextDispatch(entries: readonly PendingAction[]) {
    return entries.find(unresolvedDispatch) ?? entries.find((a) => a.receipt) ?? entries[0];
}

export function unresolvedDispatch(action: PendingAction) {
    return action.state === "sending" || (action.state === "queued" && action.failureOutcome === "unknown");
}

/** "all" covers a predicate read, including an empty result. */
export type ObjectAccess = Map<string, Set<Key> | "all">;
export function recordKey(access: ObjectAccess, objectType: string, key: Key) {
    const prior = access.get(objectType);
    if (!prior) access.set(objectType, new Set([key]));
    else if (prior !== "all") prior.add(key);
}

/** The binding certifies a complete set of accesses. The receipt arrives
 * too late to plan a dispatch and the prediction can miss remote reads. */
export function objectAccess(capability: ActionCapability | undefined, request: ActionRequest) {
    if (!capability?.supportsIdempotency || !capability.objectAccess?.length) return;
    const access: ObjectAccess = new Map();
    for (const { objectType, parameter } of capability.objectAccess) {
        if (parameter === undefined) {
            access.set(objectType, "all");
            continue;
        }
        const input = Object.hasOwn(request.parameters, parameter)
            ? request.parameters[parameter]
            : undefined;
        const values = Array.isArray(input) ? input : [input];
        if (!values.length) return;
        for (const key of values) {
            if (typeof key !== "string" && (typeof key !== "number" || !Number.isFinite(key))) return;
            recordKey(access, objectType, key);
        }
    }
    return access;
}

/** Preserve order through unscheduled predecessors too. A type-wide
 * access depends on every outstanding key and orders all later keys. */
export function independentActions(actions: ReadonlyMap<string, ObjectAccess>, limit: number) {
    const latest = new Map<string, { all?: string; keys: Map<Key, string> }>();
    const ready = dependencyLayers(actions, (access, id) => {
        const depends = new Set<string>();
        for (const [type, keys] of access) {
            let prior = latest.get(type);
            if (!prior) latest.set(type, (prior = { keys: new Map() }));
            if (prior.all !== undefined) depends.add(prior.all);
            if (keys === "all") {
                for (const previous of prior.keys.values()) depends.add(previous);
                prior.keys.clear();
                prior.all = id;
            } else {
                for (const key of keys) {
                    const previous = prior.keys.get(key);
                    if (previous !== undefined) depends.add(previous);
                    prior.keys.set(key, id);
                }
            }
        }
        return depends;
    });
    return ready[0]?.slice(0, limit) ?? [];
}
