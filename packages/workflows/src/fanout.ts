import {
    mergeActionDependencies,
    compileActionDependencies,
    independentActions,
    type ActionAccess,
    type ActionDependencies,
} from "@party-stack/ontology-storage/module";
import { analyzeDelivery, type DeliveryPlan } from "./compiler.js";
import type { OntologyIR } from "@party-stack/ontology-spec";

type Values = Record<string, unknown>;
type Capability = {
    readonly name: string;
    readonly supportsIdempotency: boolean;
    readonly access?: ActionAccess;
};

/**
 * Plan an explicit independent-items experiment over an authorized, frozen
 * selection. A release must be pinned to the same authority and capabilities
 * throughout admission. Never infer them from a prediction or from the schema.
 *
 * This is NOT an optimization of ordinary ordered forEach: a sibling may
 * already have committed when another sibling fails. Keep it out of the
 * public builder until callers can opt in to that behavior.
 */
export function prepareFanout(
    ir: OntologyIR,
    plan: DeliveryPlan<unknown>,
    selection: string,
    authority: readonly Capability[]
) {
    const operations = analyzeDelivery(ir, plan);
    const loop = operations.find((op) => op.name === selection);
    if (!loop?.loop) throw new TypeError("Expected a workflow selection.");
    const item = loop.loop.item.name;
    const actions = new Map(authority.map((a) => [a.name, compileActionDependencies(a)]));
    const accesses: ((values: Values) => ActionDependencies | undefined)[] = [];
    let proven = actions.size === authority.length;
    // An item is the unit of independence. Within one item all operations
    // retain their original order, including joins. Reserve both arms of a
    // conditional. An inner selection or opaque effect is a barrier.
    for (const op of operations) {
        if (op.parent !== selection) continue;
        const request = op.request;
        if (request.kind === "notify") continue;
        if (
            request.kind === "applyAction" &&
            op.dependencies.every((i) => operations[i]!.parent !== selection)
        ) {
            const resolve = actions.get(request.action);
            if (resolve) {
                accesses.push((values) => {
                    for (const name of request.parameters.inputs) if (!Object.hasOwn(values, name)) return;
                    return resolve(request.parameters(values));
                });
                continue;
            }
        }
        proven = false;
    }
    function resolveItem(parameters: Values, row: Values): ActionDependencies | undefined {
        if (!proven || !accesses.length) return;
        const values = { ...parameters, [item]: row };
        const keys: ActionDependencies = { reads: new Map(), writes: new Map() };
        try {
            for (const access of accesses) {
                const next = access(values);
                if (!next) return;
                mergeActionDependencies(keys, next);
            }
        } catch {
            // E.g. a cast could fail. Leave execution to the ordered path.
            return;
        }
        return keys;
    }

    // The authority's outbox planner checks ALL earlier candidates,
    // including ones skipped this round. Only hold a bounded prefix of
    // resolved keys. A barrier drains it, runs alone, then allows new work.
    return function* waves(parameters: Values, rows: readonly Values[], limit: number) {
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 128)
            throw new RangeError("Expected a concurrency limit from 1 to 128.");
        const pending = new Map<number, ActionDependencies>();
        let next = 0;
        let barrier: number | undefined;
        while (next < rows.length || pending.size || barrier !== undefined) {
            while (barrier === undefined && next < rows.length && pending.size < 4 * limit) {
                const keys = resolveItem(parameters, rows[next]!);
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
    };
}
