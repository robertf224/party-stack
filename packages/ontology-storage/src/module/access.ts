import { compileRecord, recordExpression, type Expression } from "@party-stack/ontology-spec";
import type { Key } from "../model.js";

/** An action key expression is evaluated against its invocation parameters.
 * Omit the key to cover the entire type, including rows that don't yet exist. */
export interface ObjectAccess {
    readonly objectType: string;
    readonly key?: Expression;
}

/** A complete upper bound. Include authorization reads and indirect effects.
 * A write also reserves the old value of that key. Omit the entire analysis
 * when the authority cannot prove it, for example for arbitrary JS handlers. */
export interface ActionAccess {
    readonly reads: readonly ObjectAccess[];
    readonly writes: readonly ObjectAccess[];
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
    // Reject volatile or unsupported expressions when preparing a plan.
    // Reconciliation and retries only need to evaluate this plan.
    return keys.map(({ objectType, key }) => ({
        objectType,
        read: key === undefined ? undefined : compileRecord(recordExpression({ key })),
    }));
}

function resolve(keys: ReturnType<typeof compile>, parameters: Record<string, unknown>) {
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
export function compileActionDependencies(capability: {
    readonly supportsIdempotency: boolean;
    readonly access?: ActionAccess;
}): ((parameters: Record<string, unknown>) => ActionDependencies | undefined) | undefined {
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

/** A duplicate declaration is ambiguous, even when the last declaration
 * happens to grant more concurrency. Never let wire order decide. */
export function actionDependenciesByName(
    capabilities: readonly {
        readonly name: string;
        readonly supportsIdempotency: boolean;
        readonly access?: ActionAccess;
    }[] = []
) {
    const plans = new Map<string, ReturnType<typeof compileActionDependencies>>();
    for (const capability of capabilities)
        plans.set(
            capability.name,
            plans.has(capability.name) ? undefined : compileActionDependencies(capability)
        );
    return plans;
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

/** Within one scheduling unit reserve every possible read and write. */
function mergeActionDependencies(into: ActionDependencies, source: ActionDependencies) {
    addKeys(into.reads, source.reads);
    addKeys(into.writes, source.writes);
}

/** Only the next dispatch group can be admitted. Subsequent predictions
 * can change during reconciliation, so avoid building a speculative DAG.
 * Include skipped predecessors in the prefix and test before extending it. */
export function independentActions<K>(actions: ReadonlyMap<K, ActionDependencies>, limit: number) {
    const reads: KeyAccess = new Map(),
        writes: KeyAccess = new Map();
    const ready: K[] = [];
    for (const [id, access] of actions) {
        if (
            !overlaps(access.reads, writes) &&
            !overlaps(access.writes, reads) &&
            !overlaps(access.writes, writes)
        ) {
            ready.push(id);
            if (ready.length === limit) break;
        }
        mergeActionDependencies({ reads, writes }, access);
    }
    return ready;
}

/** A frozen batch may be planned ahead. Check even skipped predecessors
 * before admitting a member and bound lookahead so a hot key cannot grow the
 * working set. An opaque request drains the prefix and runs alone. */
export function* actionWaves(
    count: number,
    resolve: (index: number) => ActionDependencies | undefined,
    limit: number
) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 128)
        throw new RangeError("Expected a concurrency limit from 1 to 128.");
    const pending = new Map<number, ActionDependencies>();
    let next = 0;
    let barrier: number | undefined;
    while (next < count || pending.size || barrier !== undefined) {
        while (barrier === undefined && next < count && pending.size < 4 * limit) {
            const keys = resolve(next);
            if (keys) pending.set(next, keys);
            else barrier = next;
            next++;
        }
        if (pending.size) {
            const selected = independentActions(pending, limit);
            for (const i of selected) pending.delete(i);
            yield selected;
        } else if (barrier !== undefined) {
            yield [barrier];
            barrier = undefined;
        }
    }
}
