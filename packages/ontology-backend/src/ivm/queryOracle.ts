import { planTemporalQuery } from "@party-stack/ontology-spec/query/ir";
import { evaluateQuery } from "@party-stack/ontology-storage";
import { Clock, Effect } from "effect";
import { expect } from "vitest";
import { executeQuery, type QueryReader } from "../query.js";
import { queryMaterializer } from "../query.js";
import { committedQuery, type QueryWrites } from "./committed.js";
import { planIncremental } from "./plan.js";
import { QueryInput, type IncrementalQuery, type SourceRow } from "./queryInput.js";
import type { OntologyIR, QueryDocument } from "@party-stack/ontology-spec";

export const relationQuery = (...args: Parameters<typeof planIncremental>) =>
    Effect.map(planIncremental(...args), (plan) => (plan?.kind === "relations" ? plan.evaluate : undefined));

/** Feed every physical read the same snapshot, including replacements and
 * discarded evaluations. Check every committed delta against an independent
 * reference execution, and ensure published snapshots never mutate. */
export function queryOracle(
    ir: OntologyIR,
    document: QueryDocument,
    plan: IncrementalQuery,
    rows: (type: string) => SourceRow[],
    inputs?: Record<string, unknown>
) {
    const materialized = queryMaterializer();
    const committed = committedQuery({ ir }, document, inputs);
    const result = queryMaterializer();
    const prior = new Map<string, Map<SourceRow["key"], SourceRow>>();
    const reader: QueryReader = {
        ir,
        loadSubset: (type, scan) => Effect.succeed(evaluateQuery(rows(type), scan)),
    };
    const open = new Map<string, QueryInput>();
    let revision = -1;
    return Effect.fnUntraced(function* (replacement: boolean, retry: boolean) {
        const used = new Set<string>();
        const commit = yield* plan(({ scan, retain }) =>
            Effect.sync(() => {
                const key = JSON.stringify(scan);
                const input = open.get(key) ?? new QueryInput(scan.query, retain);
                const reset = !open.has(key) || replacement;
                const fresh = evaluateQuery(rows(scan.objectType), scan.query);
                const next = new Set(fresh.map((r) => r.key));
                input.apply({
                    revision: revision + 1,
                    reset,
                    rows: reset ? fresh : fresh.filter((r) => r !== input.current.get(r.key)),
                    removed: reset ? [] : [...input.current.keys()].filter((k) => !next.has(k)),
                });
                used.add(key);
                open.set(key, input);
                return input;
            })
        );
        if (retry) return;
        revision++;
        const last = materialized.read();
        const previous = structuredClone(last);
        materialized.apply({ revision, reset: revision === 0, roots: commit() });
        for (const [id, input] of open) {
            if (!used.has(id)) open.delete(id);
            else input.before.clear();
        }
        // The authority has no replica change batches. Give that path only
        // the identities written since its last tick (or simulate eviction).
        const writes: Array<QueryWrites[number]> = [];
        for (const { name } of ir.objectTypes) {
            const before = prior.get(name);
            const current = new Map(rows(name).map((row) => [row.key, row]));
            for (const key of new Set([...current.keys(), ...(before?.keys() ?? [])])) {
                if (current.get(key) !== before?.get(key)) writes.push({ objectType: name, key });
            }
            prior.set(name, current);
        }
        const batch = yield* committed(reader, replacement ? null : writes);
        if (!batch) throw new Error("Expected an incremental authority plan");
        const lastResult = result.read();
        const previousResult = structuredClone(lastResult);
        result.apply({ ...batch.batch, revision });
        const snapshot = yield* executeQuery(document, { reader, inputs, strategy: "reference" });
        expect(result.read()).toEqual(snapshot.value);
        expect(lastResult).toEqual(previousResult);
        expect(materialized.read()).toEqual(snapshot.value);
        expect(last).toEqual(previous);
    });
}

/** Snapshot execution is deliberately independent of the moving bounds
 * and of the retained result. Measure only the work of the live reader. */
export function clockOracle(
    ir: OntologyIR,
    document: QueryDocument,
    rows: (type: string) => readonly SourceRow[]
) {
    const state = committedQuery({ ir }, document);
    const materialized = queryMaterializer();
    const clock = planTemporalQuery(document)!;
    let previous: number | undefined;
    let count = 0;
    const reader: QueryReader = {
        ir,
        loadSubset: (type, query) =>
            Effect.sync(() => {
                const matches = evaluateQuery([...rows(type)], query);
                count += matches.length;
                return matches;
            }),
    };
    return Effect.fnUntraced(function* (writes: QueryWrites | null) {
        count = 0;
        const at = yield* Clock.currentTimeMillis;
        const update = yield* state(reader, writes);
        if (!update) throw new Error("Expected a maintained clock.");
        const work = count;
        expect(update.batch.reset).toBe(writes === null || previous === undefined || previous > at);
        previous = at;
        materialized.apply(update.batch);
        const snapshot = yield* executeQuery(clock.at(at), { reader, strategy: "reference" });
        const expected = clock.unpack(snapshot.value, at);
        expect(materialized.read()).toEqual(expected.visible);
        expect(update.next).toEqual(expected.next);
        return work;
    });
}
