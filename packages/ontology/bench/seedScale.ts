/// <reference types="node" />
/** node --expose-gc packages/ontology/bench/seedScale.ts [rows] [seed]
 * Time individual phases. Check the same indexed rows from each end of a stream.
 * Do not retain the data or depend on the order in which an app requests pages. */
import { deepStrictEqual, equal, ok } from "node:assert/strict";
import { seedOntology, syntheticOntology } from "@party-stack/ontology-seed";
import { Type, StringConstraint, type OntologyIR, type TypeDef } from "@party-stack/ontology-spec";

const [rows = 1_000_000, seed = 42] = process.argv.slice(2).map(Number);
ok(Number.isSafeInteger(rows) && rows > 0);
const field = (name: string, type: TypeDef = Type.string({})) => ({ name, displayName: name, type });
const ir: OntologyIR = {
    types: [],
    functions: [],
    actionTypes: [],
    objectTypes: [
        {
            name: "Zone",
            displayName: "Zone",
            pluralDisplayName: "Zones",
            primaryKey: "id",
            properties: [field("id", Type.integer({})), field("label")],
        },
        {
            name: "Reading",
            displayName: "Reading",
            pluralDisplayName: "Readings",
            primaryKey: "id",
            properties: [
                field("id"),
                field("zone", Type.integer({})),
                field("label"),
                field(
                    "status",
                    Type.string({
                        constraint: StringConstraint.enum({
                            options: ["new", "seen", "complete"].map((value) => ({ value })),
                        }),
                    })
                ),
                field("score", Type.integer({})),
                field("active", Type.boolean({})),
            ],
        },
    ],
    linkTypes: [
        {
            source: { objectType: "Reading", name: "readings", displayName: "Readings" },
            target: { objectType: "Zone", name: "zone", displayName: "Zone" },
            cardinality: "many",
            foreignKey: "zone",
        },
    ],
};
const ms = (start: number) => Math.round((performance.now() - start) * 100) / 100;
function stream(count: number) {
    const start = performance.now();
    const data = seedOntology(ir, {
        version: 1,
        seed,
        objects: {
            Zone: { count: 100 },
            Reading: {
                count,
                properties: {
                    zone: { kind: "reference", target: "Zone", hot: { count: 10, probability: 0.8 } },
                },
            },
        },
    });
    const first = data.row("Reading", 0),
        last = data.row("Reading", count - 1);
    const setupMs = ms(start);
    globalThis.gc?.();
    const before = process.memoryUsage().heapUsed;
    const begin = performance.now();
    let emitted = 0,
        hot = 0,
        checksum = 0;
    for (const row of data.rows("Reading")) {
        if (emitted === 0) deepStrictEqual(row, first);
        if (emitted === count - 1) deepStrictEqual(row, last);
        const zone = Number(row.zone);
        ok(zone > 0 && zone <= 100);
        if (zone <= 10) hot++;
        checksum += Number(row.score);
        emitted++;
    }
    const streamMs = ms(begin);
    globalThis.gc?.();
    const heapDeltaBytes = globalThis.gc ? process.memoryUsage().heapUsed - before : undefined;
    equal(emitted, count);
    console.log(JSON.stringify({ seed, count, setupMs, streamMs, heapDeltaBytes, hot, checksum }));
}
for (const count of new Set([10_000, 100_000, rows].filter((n) => n <= rows))) stream(count);
for (const scale of [0.05, 1, 3]) {
    const start = performance.now();
    const schema = syntheticOntology({ scale, seed });
    const schemaMs = ms(start);
    const then = performance.now();
    const data = seedOntology(schema, { version: 1, seed, objects: { Type0: { count: rows } } });
    equal(data.row("Type0", rows - 1).id, "Type0-" + rows);
    console.log(
        JSON.stringify({
            seed,
            types: schema.objectTypes.length,
            links: schema.linkTypes.length,
            actions: schema.actionTypes.length,
            schemaMs,
            singleTypeMs: ms(then),
        })
    );
}
