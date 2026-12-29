import { planTemporalQuery } from "@party-stack/ontology-spec/query/ir";
import { evaluateQuery, type Key, type Query } from "@party-stack/ontology-storage";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Clock, Effect } from "effect";
import { expect } from "vitest";
import { executeQuery, type QueryReader } from "../query.js";
import { durableSelection } from "./durable.js";
import type { QueryWrites } from "./committed.js";
import type { Entity, SourceRow } from "./queryInput.js";
import type { OntologyIR, QueryDocument } from "@party-stack/ontology-spec";

/** Evict the entire plan between transactions. Only Tables survives. The
 * independently interpreted reference query must agree after every tick. */
export const durableOracle = Effect.fnUntraced(function* (
    ir: OntologyIR,
    document: QueryDocument,
    identify: (row: Entity) => string,
    rows: (objectType: string) => readonly SourceRow[],
    inputs?: Record<string, unknown>
) {
    const tables = yield* Memory.make();
    const scope = "test";
    const item = document.select[0]!;
    if (item.kind !== "sub") throw new Error("Missing selection");
    const name = item.value.name;
    const project = (value: Entity) => value[name] as Entity[];
    const visible = new Map<string, Entity>();
    const loads: { objectType: string; query?: Query; count: number; columns?: readonly string[] }[] = [];
    const reader: QueryReader = {
        ir,
        loadSubset: (objectType, query, columns) =>
            Effect.sync(() => {
                const result = evaluateQuery([...rows(objectType)], query);
                loads.push({ objectType, query, count: result.length, ...(columns ? { columns } : {}) });
                return !columns
                    ? result
                    : result.map(({ key, value }) => ({
                          key,
                          value: Object.fromEntries(
                              columns
                                  .filter((name) => Object.hasOwn(value, name))
                                  .map((name) => [name, value[name]])
                          ),
                      }));
            }),
    };
    const read = (writes: QueryWrites | null, due?: readonly string[], contract = "1") =>
        tables
            .withReadTransaction(
                durableSelection(document, inputs, { tables, scope, contract, identify, project, due })({
                    ir,
                })(reader, writes)
            )
            .pipe(
                Effect.map((result) => {
                    if (!result) throw new Error("Expected a durable plan");
                    return result;
                })
            );
    const advance = Effect.fnUntraced(function* (
        writes: QueryWrites | null,
        options?: { due?: readonly string[]; contract?: string; crash?: boolean }
    ) {
        loads.length = 0;
        const run = read(writes, options?.due, options?.contract);
        if (options?.crash) {
            const abandoned = yield* run;
            const failure = yield* Effect.result(
                tables.withTransaction(abandoned.commit.pipe(Effect.andThen(Effect.fail("interrupted"))))
            );
            expect(failure).toMatchObject({ _tag: "Failure", failure: "interrupted" });
            loads.length = 0;
        }
        const change = yield* run;
        const work = loads.slice();
        yield* change.commit;
        if (change.keys) for (const id of change.keys) visible.delete(id);
        else visible.clear();
        for (const row of change.rows) visible.set(identify(row), row);
        const clock = planTemporalQuery(document);
        const ms = yield* Clock.currentTimeMillis;
        const reference = yield* executeQuery(clock?.at(ms) ?? document, {
            reader,
            inputs,
            strategy: "reference",
        });
        const expected = project(reference.value);
        expect(visible).toEqual(new Map(expected.map((row) => [identify(row), row])));
        expect(change.next).toEqual(clock?.unpack(reference.value, ms).next);
        return { ...change, work };
    });
    const dirty = (objectType: string, ...keys: Key[]) => keys.map((key) => ({ objectType, key }));
    return { tables, scope, advance, read, dirty };
});
