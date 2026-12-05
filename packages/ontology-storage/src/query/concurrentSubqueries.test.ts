import * as q from "@party-stack/ontology-spec/query/ir";
import { Deferred, Effect } from "effect";
import { expect, test } from "vite-plus/test";
import { executeQuery } from "./execute.js";
import type { Query, Row } from "../model.js";
import type { OntologyIR } from "@party-stack/ontology-spec";

const ir: OntologyIR = { types: [], objectTypes: [], linkTypes: [], actionTypes: [], queryFunctionTypes: [] };
const sub = (name: string, objectType: string) =>
    q.sub(name, {
        from: { source: { objectType }, binding: "row" },
        select: [q.selectField("id", q.field("row", "id"))],
    });

test("sibling subqueries read their sources at once and still assemble in selection order", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            const started: string[] = [];
            // Each source answers only once every source has been asked: run one at a time, the
            // query would never finish.
            const allAsked = yield* Deferred.make<void>();
            const sources = ["A", "B", "C"];
            const reader = {
                ir,
                untypedSources: new Set(sources),
                loadSubset: (type: string, _scan: Query = {}) =>
                    Effect.gen(function* () {
                        started.push(type);
                        if (started.length === sources.length) yield* Deferred.succeed(allAsked, undefined);
                        yield* Deferred.await(allAsked);
                        return [{ key: type, value: { id: type } }] as Row<Record<string, unknown>>[];
                    }),
            };
            const result = yield* executeQuery(
                {
                    select: [
                        sub("c", "C"),
                        q.selectField("constant", q.literal(1)),
                        sub("a", "A"),
                        sub("b", "B"),
                    ],
                },
                { reader, error: (failure) => new Error(failure.message) }
            ).pipe(Effect.timeout("1 second"));
            expect(started.sort()).toEqual(["A", "B", "C"]);
            expect(Object.keys(result.value)).toEqual(["c", "constant", "a", "b"]);
            expect(result.value).toEqual({
                c: [{ id: "C" }],
                constant: 1,
                a: [{ id: "A" }],
                b: [{ id: "B" }],
            });
        })
    );
});
