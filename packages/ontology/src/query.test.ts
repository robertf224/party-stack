import { makeOwnedBackend } from "@party-stack/ontology-backend/owned";
import { makeOntologyServer } from "@party-stack/ontology-server";
import { o } from "@party-stack/ontology-spec";
import * as q from "@party-stack/ontology-spec/query";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { MemoryRuntime, Runtimes } from "@party-stack/runtime";
import { Effect, Layer } from "effect";
import { expect, expectTypeOf, test } from "vite-plus/test";
import { createOntologyClient } from "./client.js";
import { createLiveOntology } from "./live/LiveOntology.js";
import { localClient } from "./local.js";
import type { OntologyIR } from "@party-stack/ontology-spec";

const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    actionTypes: [],
    queryFunctionTypes: [],
    objectTypes: [
        {
            name: "Task",
            displayName: "Task",
            pluralDisplayName: "Tasks",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "ID", type: o.string({}) },
                { name: "status", displayName: "Status", type: o.string({}) },
                { name: "points", displayName: "Points", type: o.optional({ type: o.double({}) }) },
            ],
        },
    ],
};

test("LiveOntology.query runs a grouped query once through its server, without syncing rows", async () => {
    const server = Effect.gen(function* () {
        const platform = yield* Layer.build(Runtimes.layer(MemoryRuntime.layer));
        const backend = yield* makeOwnedBackend({
            namespace: "query",
            ir,
            tables: yield* Memory.make(),
            mutators: {},
        });
        yield* backend.storage.transaction((tx) =>
            Effect.forEach(
                [
                    { id: "a", status: "open", points: 1 },
                    { id: "b", status: "open", points: 5 },
                    { id: "c", status: "done", points: 2 },
                    { id: "d", status: "done" },
                ],
                (task) => tx.put("Task", task)
            )
        );
        return yield* makeOntologyServer({
            enableRealtime: true,
            replicas: {},
            routes: {
                tasks: {
                    kind: "replica",
                    definition: { kind: "static", ir },
                    backend,
                    dangerouslyAllowInternalAccess: true,
                },
            },
        }).pipe(Effect.provideContext(platform));
    });
    const client = await createOntologyClient(localClient(server));
    try {
        const live = await createLiveOntology({ client, ontology: "tasks" });
        try {
            const result = await live.query(
                {
                    inputs: [{ name: "minimum", displayName: "minimum", type: o.double({}) }],
                    select: [
                        q.sub("byStatus", {
                            from: { source: { objectType: "Task" }, binding: "t" },
                            groupBy: {
                                binding: "g",
                                keys: [{ name: "status", expression: q.field("t", "status") }],
                            },
                            orderBy: [{ expression: q.field("g", "status") }],
                            select: [
                                q.selectField("status", q.field("g", "status")),
                                q.selectField("count", q.count()),
                                q.selectField("points", q.sum(q.field("t", "points"))),
                                q.selectField(
                                    "large",
                                    q.count(undefined, {
                                        where: q.gte(q.field("t", "points"), q.input("minimum")),
                                    })
                                ),
                            ],
                        }),
                    ],
                },
                { inputs: { minimum: 2 } }
            );
            expect(result).toEqual({
                byStatus: [
                    { status: "done", count: 2, points: 2, large: 1 },
                    { status: "open", count: 2, points: 6, large: 1 },
                ],
            });
            const typed = q.queryBuilder<{
                objectTypes: { Task: { id: string; status: string; points?: number } };
                actionTypes: {};
                queryFunctionTypes: {};
            }>();
            const totals = await live.query(
                typed.document({
                    totals: typed.from("Task").aggregate((task) => ({
                        count: typed.count(),
                        points: typed.sum(task.points),
                        done: typed.count({ where: typed.eq(task.status, "done") }),
                    })),
                })
            );
            expectTypeOf(totals).toEqualTypeOf<{
                totals: { count: number; points: number | undefined; done: number };
            }>();
            expect(totals).toEqual({ totals: { count: 4, points: 8, done: 2 } });
            // One-shot: the query installs nothing in the view's replica.
            const cached = await Effect.runPromise(
                live.replica.readSubset({ from: { source: { objectType: "Task" }, binding: "t" } })
            );
            expect(cached).toEqual([]);
        } finally {
            await live.cleanup();
        }
    } finally {
        await client.cleanup();
    }
});
