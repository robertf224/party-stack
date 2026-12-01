import { it } from "@effect/vitest";
import { makeOntologyBackend } from "@party-stack/ontology-backend";
import { compileObjectSubset } from "@party-stack/ontology-backend/subset";
import { o, type OntologyIR } from "@party-stack/ontology-spec";
import { evaluateQuery } from "@party-stack/ontology-storage";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { makeNetworkConnectivity } from "@party-stack/runtime";
import { Effect, Fiber, Stream } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";
import { replicaController } from "./internal.js";
import { makeReplica } from "./service.js";
import { makeSampler } from "./status.js";
import type { ReplicaStatus } from "./status.js";
import type { ReadTransaction, TablesService } from "@party-stack/ontology-storage/tables";

const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    queryFunctionTypes: [],
    actionTypes: [],
    objectTypes: [
        {
            name: "Item",
            displayName: "Item",
            pluralDisplayName: "Items",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "Id", type: o.string({}) },
                { name: "title", displayName: "Title", type: o.string({}) },
            ],
        },
    ],
};
const rows = Array.from({ length: 40 }, (_, index) => ({
    key: `item-${index}`,
    value: { id: `item-${index}`, title: `Title ${index}` },
}));
const items = { from: { source: { objectType: "Item" }, binding: "item" } };

/** Counts every measurement of stored sizes and every read of an object table's rows. */
const counted = (tables: TablesService) => {
    const counts = { measurements: 0, objectReads: 0 };
    const objectTable = (name: string) => name.includes('"Item"');
    const count = <Tx extends ReadTransaction>(tx: Tx): Tx => ({
        ...tx,
        storedBytes: (measured) => {
            counts.measurements++;
            return tx.storedBytes(measured);
        },
        query: ((...args: Parameters<ReadTransaction["query"]>) => {
            const [source] = args;
            if ("name" in source && objectTable(source.name)) counts.objectReads++;
            return tx.query(...args);
        }) as ReadTransaction["query"],
    });
    const wrapped: TablesService = {
        ...tables,
        ...count(tables),
        read: (body) => tables.read((tx) => body(count(tx))),
        transaction: (body) => tables.transaction((tx) => body(count(tx))),
    };
    return { tables: wrapped, counts };
};

const fixture = Effect.fnUntraced(function* (namespace: string) {
    const storage = counted(yield* Memory.make());
    const replica = yield* makeReplica({
        namespace,
        ir,
        tables: storage.tables,
        network: yield* makeNetworkConnectivity(true),
        backend: makeOntologyBackend({
            ir,
            name: "fixture",
            sourceId: "fixture",
            supportsIdempotency: false,
            applyAction: () => Effect.die("Unexpected action"),
            queryFunction: () => Effect.void,
            loadSubset: (request) =>
                Effect.map(compileObjectSubset(ir, request), (subset) => ({
                    complete: true,
                    rows: evaluateQuery(rows, subset.query ?? {}),
                })),
        }),
    });
    return { replica, counts: storage.counts };
});

it.effect("the engine status and the system Replica row never measure or read cached objects", () =>
    Effect.gen(function* () {
        const { replica, counts } = yield* fixture("status-row");
        // Reading the system ontology starts the writer that keeps its Replica row current.
        const system = yield* replica.demand.pins.backend;
        yield* replica.demand.acquire(items);
        expect(yield* replica.readSubset(items)).toHaveLength(rows.length);
        const engine = replicaController(replica);
        for (let change = 0; change < 5; change++) {
            yield* engine.statusChanged;
            yield* Effect.yieldNow;
            const status = yield* engine.status;
            expect(status.cache).toBeUndefined();
            expect(status.demands).toHaveLength(1);
        }
        expect(
            (yield* system.loadSubset({ from: { source: { objectType: "Replica" }, binding: "r" } })).rows
        ).toHaveLength(1);
        const reads = counts.objectReads;
        expect(counts.measurements).toBe(0);
        // An explicit read measures, exactly, without reading a row.
        const measured = (yield* replica.status.get).cache?.objects;
        expect(measured?.bytes).toBeGreaterThan(rows.length * 10);
        expect(measured?.byObjectType).toEqual([{ objectType: "Item", bytes: measured?.bytes }]);
        expect(counts).toEqual({ measurements: 1, objectReads: reads });
    })
);

it.effect("a followed status samples cache usage and catches up once changes stop", () =>
    Effect.gen(function* () {
        const { replica, counts } = yield* fixture("status-stream");
        const seen: ReplicaStatus[] = [];
        const following = yield* Effect.forkChild(
            Stream.runForEach(replica.status.changes, (status) => Effect.sync(() => seen.push(status)))
        );
        yield* Effect.yieldNow;
        expect(seen.at(-1)?.cache?.objects.bytes).toBe(0);
        expect(counts.measurements).toBe(1);
        // A load changes the status many times within one sampling interval.
        yield* replica.demand.acquire(items);
        expect(yield* replica.readSubset(items)).toHaveLength(rows.length);
        for (let change = 0; change < 20; change++) {
            yield* replicaController(replica).statusChanged;
            yield* Effect.yieldNow;
        }
        expect(seen.length).toBeGreaterThan(5);
        expect(seen.at(-1)?.demands).toHaveLength(1);
        // Every emission is current except its usage, which was not measured again.
        expect(counts.measurements).toBe(1);
        expect(seen.at(-1)?.cache?.objects.bytes).toBe(0);
        // When the interval ends the stream emits once more, with the usage measured again.
        const emitted = seen.length;
        yield* TestClock.adjust("2 seconds");
        expect(seen.length).toBe(emitted + 1);
        expect(counts.measurements).toBe(2);
        const exact = (yield* replica.status.get).cache?.objects.bytes;
        expect(exact).toBeGreaterThan(rows.length * 10);
        expect(seen.at(-1)?.cache?.objects.bytes).toBe(exact);
        // Nothing changed since: no further emission or measurement, however long it is followed.
        yield* TestClock.adjust("1 minute");
        expect(seen.length).toBe(emitted + 1);
        expect(counts.measurements).toBe(3);
        yield* Fiber.interrupt(following);
    })
);

it.effect("a sampler reuses a measurement until something changed and the interval passed", () =>
    Effect.gen(function* () {
        let revision = 0;
        let measured = 0;
        let refreshed = 0;
        let costMs = 0;
        const sample = yield* makeSampler({
            measure: Effect.suspend(() => {
                measured++;
                return Effect.as(Effect.sleep(costMs), measured);
            }),
            revision: () => revision,
            minIntervalMs: 2_000,
            refresh: Effect.sync(() => {
                refreshed++;
                revision++;
            }),
        });
        expect(yield* sample).toBe(1);
        // Nothing changed: the measurement stands at any age.
        yield* TestClock.adjust("10 seconds");
        expect(yield* sample).toBe(1);
        // A change after the interval measures again.
        revision++;
        expect(yield* sample).toBe(2);
        // Changes inside the interval reuse the sample and ask for one refresh at its end.
        revision++;
        yield* TestClock.adjust("500 millis");
        expect(yield* sample).toBe(2);
        revision++;
        expect(yield* sample).toBe(2);
        yield* TestClock.adjust("1499 millis");
        expect(refreshed).toBe(0);
        yield* TestClock.adjust("1 millis");
        expect(refreshed).toBe(1);
        expect(yield* sample).toBe(3);
        // Two observers of one change share a measurement, and neither asks for another refresh.
        expect(yield* sample).toBe(3);
        yield* TestClock.adjust("10 seconds");
        expect([measured, refreshed]).toEqual([3, 1]);
        // A slow measurement spaces samples further apart: twenty times what it took.
        costMs = 500;
        revision++;
        const slow = yield* Effect.forkChild(sample);
        yield* TestClock.adjust("500 millis");
        expect(yield* Fiber.join(slow)).toBe(4);
        revision++;
        yield* TestClock.adjust("9 seconds");
        expect(yield* sample).toBe(4);
        yield* TestClock.adjust("1 seconds");
        expect(refreshed).toBe(2);
    })
);
