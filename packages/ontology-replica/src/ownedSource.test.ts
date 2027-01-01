import { readObjects, BackendError } from "@party-stack/ontology-backend";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { ownedFixture } from "@party-stack/ontology-backend/testing";
import { Type, type OntologyIR } from "@party-stack/ontology-spec";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Effect } from "effect";
import { expect, test } from "vitest";
import { makeReplica } from "./testing.js";
import type { ActionRequest } from "@party-stack/ontology-backend";
import type { OwnedTransaction } from "@party-stack/ontology-backend/owned";

const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    functions: [],
    objectTypes: [
        {
            name: "Counter",
            displayName: "Counter",
            pluralDisplayName: "Counters",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "ID", type: Type.string({}) },
                { name: "count", displayName: "Count", type: Type.integer({}) },
            ],
        },
    ],
    actionTypes: [{ name: "increment", displayName: "Increment", parameters: [] }],
};
const execute = Effect.fnUntraced(function* (tx: OwnedTransaction) {
    const previous = yield* tx.get("Counter", "one");
    yield* tx.put("Counter", { id: "one", count: Number(previous?.count ?? 0) + 1 });
});
const action = (id: string): ActionRequest => ({ id, name: "increment", parameters: {} });

test("the ordinary memory Replica connects directly to owned storage and preserves receipts after source compaction", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const owned = yield* ownedFixture({
                    namespace: "source",
                    tables: yield* Memory.make(),
                    ir,
                    mutators: { increment: execute },
                });
                const child = yield* makeReplica({
                    namespace: "child",
                    tables: yield* Memory.make(),
                    ir,
                    backend: owned,
                    execute,
                    startSync: false,
                    outbox: { retryDelayMs: 0 },
                    objectCacheGc: false,
                });
                yield* child.retainLocal("Counter");
                yield* child.syncOnce;
                for (let sequence = 1; sequence <= 10; sequence++) {
                    const id = `action-${sequence}`;
                    yield* child.enqueue(action(id));
                    expect((yield* child.get("Counter", "one"))?.count).toBe(sequence);
                    yield* child.syncOnce;
                    yield* child.syncOnce;
                    expect(yield* child.pending).toEqual([]);
                    expect((yield* child.confirmed.get("Counter", "one"))?.count).toBe(sequence);
                    expect((yield* child.actionStatus(id)).receipt?.outcome).toBe("committed");
                }
                expect((yield* readObjects(owned, objectSubset("Counter"))).rows[0]?.value.count).toBe(10);
            })
        )
    );
});

test("lost owned-source replies recover from committed state without repeating the mutator", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const owned = yield* ownedFixture({
                    namespace: "source",
                    tables: yield* Memory.make(),
                    ir,
                    mutators: { increment: execute },
                });
                let submissions = 0;
                const backend = {
                    ...owned,
                    applyAction: Effect.fnUntraced(function* (request: ActionRequest) {
                        submissions++;
                        const receipt = yield* owned.applyAction(request);
                        if (submissions > 1) return receipt;
                        return yield* new BackendError({
                            operation: "transport",
                            kind: "Unavailable",
                            message: "Reply lost.",
                            retryable: true,
                        });
                    }),
                };
                const child = yield* makeReplica({
                    namespace: "child",
                    tables: yield* Memory.make(),
                    ir,
                    backend,
                    execute,
                    startSync: false,
                    outbox: { retryDelayMs: 0 },
                    objectCacheGc: false,
                });
                yield* child.retainLocal("Counter");
                yield* child.syncOnce;
                yield* child.enqueue(action("one"));
                expect((yield* Effect.result(child.syncOnce))._tag).toBe("Failure");
                expect((yield* child.pending)[0]?.state).toBe("queued");
                yield* child.syncOnce;
                expect(submissions).toBe(2);
                expect(yield* child.pending).toEqual([]);
                expect((yield* child.get("Counter", "one"))?.count).toBe(1);
                expect((yield* child.receipt("one"))?.outcome).toBe("committed");
            })
        )
    );
});
