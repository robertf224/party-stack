import { executeQuery, type QueryReader } from "@party-stack/ontology-backend/query";
import { queryMaterializer } from "@party-stack/ontology-backend/query";
import { evaluateQuery } from "@party-stack/ontology-storage";
import { Effect } from "effect";
import { expect } from "vitest";
import { QueryInput, type IncrementalQuery, type SourceRow } from "./queryInput.js";
import type { OntologyIR, QueryDocument } from "@party-stack/ontology-spec";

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
    const reader: QueryReader = {
        ir,
        loadSubset: (type, scan) => Effect.succeed(evaluateQuery(rows(type), scan)),
    };
    const open = new Map<string, QueryInput>();
    let revision = -1;
    return Effect.fnUntraced(function* (replacement: boolean, retry: boolean) {
        const used = new Set<string>();
        const commit = yield* plan(({ scan }) =>
            Effect.sync(() => {
                const key = JSON.stringify(scan);
                const input = open.get(key) ?? new QueryInput(scan.query);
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
        const snapshot = yield* executeQuery(document, { reader, inputs, strategy: "reference" });
        expect(materialized.read()).toEqual(snapshot.value);
        expect(last).toEqual(previous);
    });
}
