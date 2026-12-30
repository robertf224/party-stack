import { compileRecord, recordExpression } from "@party-stack/ontology-spec";
import type { ActionCapability, ActionRequest, ObjectAccess } from "@party-stack/ontology-backend";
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
export type KeyAccess = Map<string, Set<Key> | "all">;
export interface ActionDependencies {
    reads: KeyAccess;
    writes: KeyAccess;
}
export function recordKey(access: KeyAccess, objectType: string, key: Key) {
    const prior = access.get(objectType);
    if (!prior) access.set(objectType, new Set([key]));
    else if (prior !== "all") prior.add(key);
}

function compile(keys: readonly ObjectAccess[]) {
    // Reject volatile or unsupported expressions when opening the replica.
    // Reconciliation and retries only need to evaluate this plan.
    return keys.map(({ objectType, key }) => ({
        objectType,
        read: key === undefined ? undefined : compileRecord(recordExpression({ key })),
    }));
}

function resolve(keys: ReturnType<typeof compile>, parameters: ActionRequest["parameters"]) {
    const access: KeyAccess = new Map();
    for (const { objectType, read } of keys) {
        if (!objectType) return;
        if (!read) {
            access.set(objectType, "all");
            continue;
        }
        // No context, clock, random source or provider access during
        // planning. In particular, never evaluate a missing default here.
        for (const field of read.inputs)
            if (!Object.hasOwn(parameters, field) || parameters[field] === undefined) return;
        const input = read(parameters).key;
        const values = Array.isArray(input) ? input : [input];
        if (!values.length) return;
        for (const value of values) {
            if (typeof value !== "string" && (typeof value !== "number" || !Number.isFinite(value))) return;
            recordKey(access, objectType, value);
        }
    }
    return access;
}

/** The binding certifies a complete set of accesses. The receipt arrives
 * too late to plan a dispatch and the prediction can miss remote reads. */
export function compileActionDependencies(
    capability: ActionCapability
): ((parameters: ActionRequest["parameters"]) => ActionDependencies | undefined) | undefined {
    if (!capability.supportsIdempotency || !capability.access) return;
    try {
        const read = compile(capability.access.reads);
        const write = compile(capability.access.writes);
        if (!read.length && !write.length) return;
        return (parameters) => {
            try {
                const reads = resolve(read, parameters);
                const writes = resolve(write, parameters);
                if (reads && writes) return { reads, writes };
            } catch {
                // This invocation cannot prove its keys. Dispatch serially.
            }
        };
    } catch {
        // Invalid or unsupported expressions can only remove concurrency.
    }
}

function overlaps(current: KeyAccess, previous: KeyAccess) {
    for (const [type, keys] of current) {
        const prior = previous.get(type);
        if (!prior) continue;
        if (keys === "all" || prior === "all") return true;
        for (const key of keys) if (prior.has(key)) return true;
    }
    return false;
}
function addKeys(into: KeyAccess, access: KeyAccess) {
    for (const [type, keys] of access) {
        if (keys === "all") into.set(type, "all");
        else for (const key of keys) recordKey(into, type, key);
    }
}

/** Only the next dispatch group can be admitted. Subsequent predictions
 * can change during reconciliation, so avoid building a speculative DAG.
 * Include skipped predecessors in the prefix and test before extending it. */
export function independentActions(actions: ReadonlyMap<string, ActionDependencies>, limit: number) {
    const reads: KeyAccess = new Map(),
        writes: KeyAccess = new Map();
    const ready: string[] = [];
    for (const [id, access] of actions) {
        if (
            !overlaps(access.reads, writes) &&
            !overlaps(access.writes, reads) &&
            !overlaps(access.writes, writes)
        ) {
            ready.push(id);
            if (ready.length === limit) break;
        }
        addKeys(reads, access.reads);
        addKeys(writes, access.writes);
    }
    return ready;
}
