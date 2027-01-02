import { Effect } from "effect";
import { BackendError } from "../errors.js";
import { exactInput, prepareInputs, type InputSource } from "./inputPlan.js";
import { projectFields } from "./projection.js";
import type { QueryReader } from "../query.js";
import type { QueryDocument } from "@party-stack/ontology-spec";
import type { TemporalQueryPlan } from "@party-stack/ontology-spec/query/ir";
import type { Key } from "@party-stack/ontology-storage";

export type DirtyKeys = Map<string, Set<Key>>;
export function changedKeys(index: DirtyKeys, name: string) {
    let ids = index.get(name);
    if (!ids) index.set(name, (ids = new Set()));
    return ids;
}

/** Use the exact same boundary probes as the snapshot planner. A time tick
 * adds only the identities whose comparison may have changed. Both sides of
 * a range, the new heads and the final values share one authorized snapshot. */
export const clockChanges = Effect.fnUntraced(function* (
    source: InputSource,
    inputs: Record<string, unknown> | undefined,
    reader: QueryReader,
    plan: TemporalQueryPlan,
    previous: number | undefined,
    at: number,
    dirty: DirtyKeys
) {
    const probes = Effect.fnUntraced(function* (document: QueryDocument, crossed: boolean) {
        const executor = yield* prepareInputs(source, document, { inputs, readFrom: "local" });
        const heads: Record<string, unknown> = Object.create(null);
        for (const item of document.select) {
            if (item.kind !== "sub" || !plan.heads.has(item.value.name)) continue;
            const query = item.value.query;
            const scan = yield* exactInput(executor, query);
            const project = projectFields(query.select, query.from.binding);
            if (!scan || !project) return;
            const rows = yield* reader.loadSubset(scan.objectType, scan.query);
            if (crossed) {
                const keys = changedKeys(dirty, scan.objectType);
                for (const row of rows) keys.add(row.key);
            } else heads[item.value.name] = rows.map((r) => project(r.value));
        }
        return heads;
    });
    if (previous !== undefined && previous < at && !(yield* probes(plan.crossings(previous, at), true)))
        return;
    const heads = yield* probes(plan.at(at), false);
    if (!heads) return;
    return yield* Effect.try({
        try: () => ({ next: plan.unpack(heads, at).next }),
        catch: () =>
            new BackendError({
                operation: "query.boundary",
                kind: "InvalidResponse",
                message: "Invalid timestamp boundary.",
                retryable: false,
            }),
    });
});
