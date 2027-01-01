import { it } from "@effect/vitest";
import { objectExecutor, readObjects, queryData, makeOntologyBackend } from "@party-stack/ontology-backend";
import { objectDocument, materializeQuery } from "@party-stack/ontology-backend/query";
import { compileObjectSubset, objectSubset } from "@party-stack/ontology-backend/subset";
import { Type, type OntologyIR } from "@party-stack/ontology-spec";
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
    functions: [],
    actionTypes: [
        {
            name: "edit",
            displayName: "Edit",

            parameters: [{ name: "secret", displayName: "Secret", type: Type.string({}) }],
        },
    ],
    objectTypes: [
        {
            name: "Item",
            displayName: "Item",
            pluralDisplayName: "Items",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "Id", type: Type.string({}) },
                { name: "title", displayName: "Title", type: Type.string({}) },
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

const fixture = Effect.fnUntraced(function* (namespace: string, online = true) {
    const storage = counted(yield* Memory.make());
    const replica = yield* makeReplica({
        namespace,
        ir,
        tables: storage.tables,
        network: yield* makeNetworkConnectivity(online),
        backend: makeOntologyBackend({
            ir,
            name: "fixture",
            sourceId: "fixture",
            supportsIdempotency: false,
            applyAction: () => Effect.die("Unexpected action"),
            executeFunction: () => Effect.void,
            execute: objectExecutor((request) =>
                Effect.map(compileObjectSubset(ir, request), (subset) => ({
                    complete: true,
                    rows: evaluateQuery(rows, subset.query ?? {}),
                }))
            ),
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
            (yield* readObjects(system, { from: { source: { objectType: "Replica" }, binding: "r" } })).rows
        ).toHaveLength(1);
        expect(counts.measurements).toBe(0);
        yield* Fiber.interrupt(following);
    })
);

it.effect("the system ontology follows the local outbox without copying action arguments", () =>
    Effect.gen(function* () {
        const { replica } = yield* fixture("pending-row", false);
        const system = yield* replica.demand.pins.backend;
        const engine = replicaController(replica);
        const events = yield* system.changes!.watch!;
        const read = readObjects(system, { from: { source: { objectType: "PendingAction" }, binding: "p" } });
        const wait = (count: number) =>
            Stream.concat(Stream.make(undefined), events).pipe(
                Stream.mapEffect(() => read),
                Stream.filter((page) => page.rows.length === count),
                Stream.runHead,
                Effect.flatMap((value) =>
                    value._tag === "Some" ? Effect.succeed(value.value.rows) : Effect.die("stream ended")
                )
            );
        yield* engine.enqueue(
            { id: "one", name: "edit", parameters: { secret: "must stay private" } },
            { optimistic: false }
        );
        const pending = yield* wait(1);
        expect(pending[0]?.value).toMatchObject({ id: "one", actionType: "edit" });
        expect(JSON.stringify(pending)).not.toContain("must stay private");
        const details = objectDocument(objectSubset("PendingAction"), ["id", "entry"]);
        const privateRows = yield* Stream.toPull(materializeQuery(replica.outbox.liveQuery(details)));
        expect((yield* privateRows)[0]?.rows).toMatchObject([
            {
                id: "one",
                entry: { invocation: { parameters: { secret: "must stay private" } } },
            },
        ]);
        // A summary query stays redacted even if the caller knows the name
        // of the owner-only column. Editing it invalidates the private view.
        const refused = yield* Effect.exit(queryData(system, details));
        expect(JSON.stringify(refused)).not.toContain("must stay private");
        expect(refused._tag).toBe("Failure");
        yield* replica.outbox.edit("one", { id: "one", name: "edit", parameters: { secret: "revised" } });
        expect((yield* privateRows)[0]?.rows).toMatchObject([
            {
                id: "one",
                entry: { invocation: { parameters: { secret: "revised" } } },
            },
        ]);
        expect((yield* read).rows).toEqual(pending);
        yield* system.applyAction({ id: "remove", name: "removePendingAction", parameters: { id: "one" } });
        expect(yield* engine.pendingActions).toEqual([]);
        expect(yield* wait(0)).toEqual([]);
        expect((yield* privateRows)[0]?.rows).toEqual([]);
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
