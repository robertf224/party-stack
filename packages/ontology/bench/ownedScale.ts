/// <reference types="node" />
/**
 * node packages/ontology/bench/ownedScale.ts [scale=1] [samples=9] [seed=42] [sqlite|memory]
 * Grow the number of types, keeping the data size and the query fixed. Exercise
 * the full owned stack, including transaction setup and model validation.
 */
import { deepStrictEqual, ok } from "node:assert/strict";
import { queryData } from "@party-stack/ontology-backend";
import { makeOwnedBackend } from "@party-stack/ontology-backend/owned";
import { seedOntology, syntheticOntology } from "@party-stack/ontology-seed";
import { Type, type QueryDocument } from "@party-stack/ontology-spec";
import * as q from "@party-stack/ontology-spec/query/ir";
import { Runtime, Platform } from "@party-stack/runtime";
import { Effect } from "effect";
import { makePlatform } from "./harness.ts";

const [scale = 1, samples = 9, seed = 42] = process.argv.slice(2, 5).map(Number);
const storage = process.argv[5] ?? "sqlite";
ok(Number.isFinite(scale) && scale >= 0.01 && Number.isSafeInteger(samples) && samples > 0);
ok(storage === "memory" || storage === "sqlite");
const ir = syntheticOntology({ scale, seed });
const data = seedOntology(ir, { version: 1, seed, objects: { Type0: { count: 50 } } });
const find: QueryDocument = {
    inputs: [{ name: "id", displayName: "ID", type: Type.string({}) }],
    select: [
        q.sub("items", {
            from: { source: { objectType: "Type0" }, binding: "item" },
            where: q.eq(q.field("item", "id"), q.input("id")),
            select: [q.selectField("id", q.field("item", "id"))],
        }),
    ],
};
const ms: Record<string, number[]> = {};
const measure = <A, E, R>(name: string, effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
        const start = performance.now();
        const result = yield* effect;
        (ms[name] ??= []).push(Number((performance.now() - start).toFixed(3)));
        return result;
    });
const platform = makePlatform(storage);
const run = Effect.gen(function* () {
    const runtime = yield* (yield* Platform).acquire({ owner: "bench", namespace: "owned" });
    const backend = yield* measure(
        "open",
        makeOwnedBackend({ ir }).pipe(Effect.provideService(Runtime, runtime))
    );
    yield* measure(
        "insert",
        backend.storage.transaction((tx) =>
            Effect.gen(function* () {
                for (const row of data.rows("Type0")) yield* tx.put("Type0", row);
            })
        )
    );
    for (let i = 0; i <= samples; i++) {
        const id = data.key("Type0", (i * 7) % 50);
        const row = yield* measure(
            i ? "get" : "firstGet",
            backend.storage.read((tx) => tx.get("Type0", id))
        );
        deepStrictEqual(row?.id, id);
        const result = yield* measure(
            i ? "query" : "firstQuery",
            queryData(backend, find, { inputs: { id } })
        );
        ok(q.equalValues(result, { items: [{ id }] }));
    }
    ok(q.equalValues(yield* queryData(backend, find, { inputs: { id: "absent" } }), { items: [] }));
    return { storage, seed, objectTypes: ir.objectTypes.length, rows: 50, ms };
});
try {
    console.log(
        JSON.stringify(await Effect.runPromise(Effect.scoped(run).pipe(Effect.provide(platform.layer))))
    );
} finally {
    platform.cleanup();
}
