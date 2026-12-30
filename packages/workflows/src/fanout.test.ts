import { ok, equal, deepStrictEqual } from "node:assert/strict";
import { it } from "@effect/vitest";
import { inputPath, schema as s } from "@party-stack/ontology-spec";
import { eq } from "@party-stack/ontology-spec/query";
import { Effect, Schema } from "effect";
import { expect } from "vite-plus/test";
import { program } from "./deliveryProgram.js";
import { prepareFanout } from "./fanout.js";

const parameters = { source: s.string(), target: s.string() };
const ontology = s.ontology({
    objectTypes: { Job: s.objectType({ primaryKey: "id", properties: { id: s.string(), ...parameters } }) },
    actionTypes: { copy: s.actionType({ parameters, returnType: s.string() }) },
});
const copy = {
    name: "copy",
    supportsIdempotency: true,
    access: {
        reads: [{ objectType: "Item", key: inputPath("source") }],
        writes: [{ objectType: "Item", key: inputPath("target") }],
    },
};
const make = (more?: "sibling" | "receipt" | "opaque") =>
    program({
        ontology,
        parameters: {},
        steps: ({ query, forEach, applyAction, caseWhen, sleep }) => {
            forEach(
                query
                    .from({ j: "Job" })
                    .select(({ j }) => ({ id: j.id, source: j.source, target: j.target })),
                (row) => {
                    const prior = applyAction("copy", { source: row.source, target: row.target });
                    if (more === "sibling")
                        caseWhen({
                            when: eq(row.id, "0"),
                            then: () => {
                                applyAction("copy", { source: row.target, target: "shared" });
                            },
                        });
                    if (more === "receipt") applyAction("copy", { source: prior, target: row.target });
                    if (more === "opaque") sleep(1);
                }
            );
        },
    });
const plan = make();
const waves = prepareFanout(ontology, plan, plan.entry, [copy]);
const jobs = (...items: string[]) => items.map(([source, target], i) => ({ source, target, id: String(i) }));
it("allows shared reads, serializes conflicting writes and retains skipped predecessors", () => {
    // b -> c must follow a -> b. c -> d cannot bypass b -> c.
    expect([...waves({}, jobs("ab", "bc", "cd", "ae", "fa", "gb"), 4)]).toEqual([
        [0, 3],
        [1, 4],
        [2, 5],
    ]);
    expect([...waves({}, jobs("ab", "ac", "ad", "ae", "af"), 2)]).toEqual([[0, 1], [2, 3], [4]]);
    expect([...waves({}, [], 4)]).toEqual([]);
    expect(() => [...waves({}, jobs("ab"), 0)]).toThrow(/limit/);
});
it("an unknown key drains its prefix before admitting any successor", () => {
    expect([...waves({}, jobs("ab", "cd", "e", "fg", "hi"), 4)]).toEqual([[0, 1], [2], [3, 4]]);
});
it("requires complete authoritative effects, including all arms and later calls", () => {
    for (const authority of [
        [],
        [copy, copy],
        [{ ...copy, supportsIdempotency: false }],
        [{ ...copy, access: { reads: [{ objectType: "Item" }], writes: copy.access.writes } }],
    ]) {
        const schedule = prepareFanout(ontology, plan, plan.entry, authority);
        expect([...schedule({}, jobs("ab", "cd"), 2)]).toEqual([[0], [1]]);
    }
    for (const mode of ["sibling", "receipt", "opaque"] as const) {
        const sequence = make(mode);
        const schedule = prepareFanout(ontology, sequence, sequence.entry, [copy]);
        expect([...schedule({}, jobs("ab", "cd"), 2)]).toEqual([[0], [1]]);
    }
});

const key = Schema.Literals(["a", "b", "c", "d", "e", "f"]);
it.effect.prop(
    "every item finishes once and every conflict keeps source order across all waves",
    [Schema.Array(Schema.Tuple([key, key])).check(Schema.isMaxLength(80)), Schema.Literals([1, 2, 3, 8])],
    ([pairs, limit]) =>
        Effect.sync(() => {
            const rows = jobs(...pairs.map(([r, w]) => r + w));
            const batches = [...waves({}, rows, limit)];
            const scheduled = new Map<number, number>();
            const serial = new Map<string, string>();
            const parallel = new Map<string, string>();
            function apply(state: Map<string, string>, i: number) {
                const [r, w] = pairs[i]!;
                state.set(w, (state.get(r) ?? r) + ":" + i);
            }
            for (let i = 0; i < pairs.length; i++) apply(serial, i);
            for (const [round, batch] of batches.entries()) {
                ok(batch.length > 0 && batch.length <= limit);
                // Complete concurrent operations in the opposite order.
                for (const i of [...batch].reverse()) {
                    equal(scheduled.has(i), false);
                    scheduled.set(i, round);
                    apply(parallel, i);
                }
            }
            deepStrictEqual(parallel, serial);
            equal(scheduled.size, rows.length);
            for (const [i, [r, w]] of pairs.entries()) {
                for (let j = 0; j < i; j++) {
                    const [beforeRead, beforeWrite] = pairs[j]!;
                    if (beforeWrite === w || beforeWrite === r || beforeRead === w)
                        ok(scheduled.get(j)! < scheduled.get(i)!);
                }
            }
        }),
    { arbitrary: { runs: 150, seed: "workflow fanout" } }
);
