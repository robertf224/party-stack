import { it } from "@effect/vitest";
import { makeOntologyBackend } from "@party-stack/ontology-backend";
import { compileObjectSubset } from "@party-stack/ontology-backend/subset";
import { o, type OntologyIR } from "@party-stack/ontology-spec";
import { evaluateQuery } from "@party-stack/ontology-storage";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { makeNetworkConnectivity } from "@party-stack/runtime";
import { Effect, Fiber, Stream } from "effect";
import { expect } from "vitest";
import { replicaController } from "./internal.js";
import { makeReplica } from "./service.js";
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

it.effect("the status and the system Replica row never measure or read cached objects", () =>
    Effect.gen(function* () {
        const { replica, counts } = yield* fixture("status-row");
        // Reading the system ontology starts the writer that keeps its Replica row current.
        const system = yield* replica.demand.pins.backend;
        const seen: ReplicaStatus[] = [];
        const following = yield* Effect.forkChild(
            Stream.runForEach(replica.status.changes, (status) => Effect.sync(() => seen.push(status)))
        );
        yield* replica.demand.acquire(items);
        expect(yield* replica.readSubset(items)).toHaveLength(rows.length);
        const engine = replicaController(replica);
        for (let change = 0; change < 5; change++) {
            yield* Effect.yieldNow;
            const status = yield* replica.status.get;
            expect(status).not.toHaveProperty("cache");
            expect(status).not.toHaveProperty("capacity");
            expect(status.demands).toHaveLength(1);
            expect(yield* engine.status).toEqual(status);
        }
        // A followed status is current after a load, and still measures nothing.
        expect(seen.length).toBeGreaterThan(2);
        expect(seen.at(-1)?.demands).toHaveLength(1);
        expect(seen.at(-1)).not.toHaveProperty("cache");
        expect(
            (yield* system.loadSubset({ from: { source: { objectType: "Replica" }, binding: "r" } })).rows
        ).toHaveLength(1);
        expect(counts.measurements).toBe(0);
        yield* Fiber.interrupt(following);
    })
);

it.effect("usage is measured when asked for, exactly, without reading a row", () =>
    Effect.gen(function* () {
        const { replica, counts } = yield* fixture("usage");
        expect((yield* replica.usage).cache.objects).toMatchObject({ bytes: 0 });
        yield* replica.demand.acquire(items);
        expect(yield* replica.readSubset(items)).toHaveLength(rows.length);
        const reads = counts.objectReads;
        const measured = counts.measurements;
        const { objects } = (yield* replica.usage).cache;
        expect(objects.bytes).toBeGreaterThan(rows.length * 10);
        expect(objects.byObjectType).toEqual([{ objectType: "Item", bytes: objects.bytes }]);
        // One measurement of stored sizes for the request, and no row read to take it.
        expect(counts.measurements).toBe(measured + 1);
        expect(counts.objectReads).toBe(reads);
        // Each request measures: nothing is kept between them.
        yield* replica.usage;
        expect(counts.measurements).toBe(measured + 2);
    })
);
