import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
// A new host process with no linked application libraries. Fail even on
// transitive imports, including lazy ones made only when the alarm goes off.
import { registerHooks } from "node:module";

registerHooks({
    resolve(specifier, context, next) {
        if (/^@party-stack\/(?:workflows|connect)(?:\/|$)/.test(specifier))
            throw new Error("Application library unavailable on this host.");
        return next(specifier, context);
    },
});
const { makeHost } = await import("@party-stack/ontology-host");
const { objectSubset } = await import("@party-stack/ontology-backend/subset");
const { decodeGraph } = await import("@party-stack/ontology-storage/module");
const { MemoryRuntime, Platform } = await import("@party-stack/runtime");
const { Effect, Schedule } = await import("effect");
const { graph, contract, activity } = JSON.parse(readFileSync(0, "utf8"));
const run = Effect.gen(function* () {
    const host = yield* makeHost();
    yield* host.deploy("app", decodeGraph(graph));
    const binding = yield* host.bind("app", contract);
    const alice = yield* binding.get({ user: "alice" });
    const bob = yield* binding.get({ user: "bob" });
    const submit = { id: "request", name: "schedule", parameters: { id: "next" } };
    const receipt = yield* alice.backend.applyAction(submit);
    assert.deepEqual(yield* alice.backend.applyAction(submit), receipt);
    const jobs = (yield* alice.openExport(activity)).backend;
    const other = (yield* bob.openExport(activity)).backend;
    const read = jobs.query(objectSubset("WorkflowRun"));
    const done = yield* read.pipe(
        Effect.repeat({
            while: (res) => res.rows[0]?.value.status !== "completed",
            times: 200,
            schedule: Schedule.spaced(10),
        })
    );
    assert.equal(done.rows.length, 1);
    assert.equal(done.rows[0].value.status, "completed");
    assert.equal(done.rows[0].value.id, receipt.result.runId);
    assert.deepEqual((yield* other.query(objectSubset("WorkflowRun"))).rows, []);
    assert.deepEqual(
        (yield* alice.backend.query(objectSubset("Reminder"))).rows.map((r) => r.value.id),
        ["next"]
    );
});
await Effect.runPromise(run.pipe(Effect.scoped, Effect.provide(Platform.layer(MemoryRuntime.layer))));
