/// <reference types="node" />
/** Run with node packages/ontology/bench/seededQueries.ts [scale] [samples] [seed].
 * Timings separate setup, empty input validation and typed parameter validation.
 * A point result should stay small even on a large application definition. */
import { deepStrictEqual, ok } from "node:assert/strict";
import { executeQuery } from "@party-stack/ontology-backend/query";
import { seedOntology } from "@party-stack/ontology-backend/testing";
import { o, type QueryDocument } from "@party-stack/ontology-spec";
import * as q from "@party-stack/ontology-spec/query/ir";
import { evaluateQuery } from "@party-stack/ontology-storage";
import { Effect } from "effect";
import { syntheticOntology } from "./syntheticOntology.ts";

const [scale = 1, samples = 5, seed = 42] = process.argv.slice(2).map(Number);
ok(scale >= 0.01 && Number.isSafeInteger(samples) && samples > 0);
const start = performance.now();
const ir = syntheticOntology(scale, seed);
const data = seedOntology(ir, { version: 1, seed, objects: { Type0: { count: 50 } } });
const rows = Array.from(data.rows("Type0"), (value) => ({ key: String(value.id), value }));
const setup = performance.now() - start;
const key = data.key("Type0", 25);
const inputs = [{ name: "id", displayName: "ID", type: o.string({}) }];
const query = (parameter: boolean): QueryDocument => ({
    inputs: parameter ? inputs : undefined,
    select: [
        q.sub("items", {
            from: { source: { objectType: "Type0" }, binding: "t" },
            where: q.eq(q.field("t", "id"), parameter ? q.input("id") : q.literal(key)),
            select: [q.selectField("id", q.field("t", "id"))],
        }),
    ],
});
const ms: Record<string, number[]> = {};
let returned = 0;
for (const parameter of [false, true]) {
    const times: number[] = [];
    for (let i = 0; i < samples; i++) {
        const t = performance.now();
        const { value } = await Effect.runPromise(
            executeQuery(query(parameter), {
                reader: {
                    ir,
                    loadSubset: (name, scan) => {
                        deepStrictEqual(name, "Type0");
                        const matching = evaluateQuery(rows, scan ?? {});
                        returned += matching.length;
                        return Effect.succeed(matching);
                    },
                },
                inputs: parameter ? { id: key } : undefined,
            })
        );
        times.push(Number((performance.now() - t).toFixed(3)));
        ok(q.equalValues(value, { items: [{ id: key }] }));
    }
    ms[parameter ? "typed" : "literal"] = times;
}
deepStrictEqual(returned, samples * 2);
console.log(
    JSON.stringify({
        seed,
        objectTypes: ir.objectTypes.length,
        actions: ir.actionTypes.length,
        samples,
        setupMs: Math.round(setup),
        returned,
        ms,
    })
);
