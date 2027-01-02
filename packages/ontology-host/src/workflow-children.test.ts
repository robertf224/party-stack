import { it } from "@effect/vitest";
import { readObjects } from "@party-stack/ontology-backend";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { implementOntology, schema as s } from "@party-stack/ontology-spec";
import { forEach as editEach } from "@party-stack/ontology-spec/program";
import { and, eq, exists, not } from "@party-stack/ontology-spec/query";
import { build, decodeGraph, encodeGraph } from "@party-stack/ontology-storage/module";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { workflow, workflowRun, workflowOntology } from "@party-stack/workflows";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { authenticatedHost, session } from "./installation.fixture.js";

const ir = s.ontology({
    id: "exports",
    user: s.string(),
    objectTypes: {
        Batch: s.objectType({ primaryKey: "id", properties: { id: s.string() } }),
        Job: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), batch: s.string(), done: s.boolean() },
        }),
    },
    actionTypes: ({ objectReference }) => ({
        exportBatch: s.actionType({
            parameters: { id: s.string(), jobs: s.list(s.string()) },
            returnType: workflowRun(),
        }),
        exportFile: s.actionType({ parameters: { job: objectReference("Job") }, returnType: workflowRun() }),
    }),
});

const app = implementOntology(ir, {
    actionTypes: {
        exportBatch: workflow(({ parameters, atomic, forEach, applyAction, waitFor, query, fail }) => {
            // The list of jobs becomes visible atomically, before children can complete.
            atomic(({ createObject }) => [
                createObject("Batch", { id: parameters.id }),
                editEach({ id: parameters.jobs }, ({ id }) => [
                    createObject("Job", { id, batch: parameters.id, done: false }),
                ]),
            ]);
            // Accepted child actions can make independent progress. The parent
            // explicitly chooses the completion condition and the failure policy.
            forEach(parameters.jobs, (job) => applyAction("exportFile", { job }), { concurrency: 4 });
            waitFor(
                query
                    .from({ b: "Batch" })
                    .where(({ b }) =>
                        and(
                            eq(b.id, parameters.id),
                            not(
                                exists(
                                    query
                                        .from({ j: "Job" })
                                        .where(({ j }) => and(eq(j.batch, b.id), eq(j.done, false)))
                                )
                            )
                        )
                    )
                    .select(({ b }) => ({ id: b.id })),
                { timeoutMs: 1000, onTimeout: () => fail("Incomplete") }
            );
        }),
        exportFile: workflow(({ parameters, sleep, atomic }) => {
            sleep(100);
            atomic(({ updateObject }) => [updateObject(parameters.job, { done: true })]);
        }),
    },
});
const graph = decodeGraph(encodeGraph(build(app)));

it.effect("a batch joins independently sleeping child workflows through one domain query", ({ expect }) =>
    Effect.gen(function* () {
        const host = yield* authenticatedHost();
        yield* host.deploy("sandbox", graph, session("owner"));
        const binding = yield* host.bind("sandbox", ir);
        const client = yield* binding.get({ user: "alice" });
        const activity = yield* client.openExport(workflowOntology);
        const runs = readObjects(activity.backend, objectSubset("WorkflowRun"));
        const jobs = readObjects(client.backend, objectSubset("Job"));
        const request = {
            id: "abc",
            name: "exportBatch",
            parameters: { id: "batch", jobs: ["a", "b", "c"] },
        };
        const receipt = yield* client.backend.applyAction(request);
        const id = (receipt.result as { runId: string }).runId;
        const settle = Effect.fnUntraced(function* (parent: string, child: string) {
            for (let n = 0; n < 100; n++) {
                yield* TestClock.adjust(0);
                const rows = (yield* runs).rows;
                if (
                    rows.length === 4 &&
                    rows.every((r) => r.value.status === (r.key === id ? parent : child))
                )
                    return rows;
            }
            return (yield* runs).rows;
        });
        const launched = yield* settle("waiting", "sleeping");
        expect(launched.find((row) => row.key === id)?.value.status).toBe("waiting");
        expect(launched.filter((row) => row.value.status === "sleeping")).toHaveLength(3);
        expect((yield* jobs).rows.filter((row) => row.value.done)).toHaveLength(0);
        yield* TestClock.adjust(100);
        const finished = yield* settle("completed", "completed");
        expect(finished.filter((row) => row.value.status === "completed")).toHaveLength(4);
        expect((yield* jobs).rows.filter((row) => row.value.done)).toHaveLength(3);
        expect((yield* client.backend.applyAction(request)).result).toEqual(receipt.result);
        expect((yield* runs).rows).toHaveLength(4);
    }).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
);
