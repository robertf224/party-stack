import { it } from "@effect/vitest";
import { makeOwnedBackend } from "@party-stack/ontology-backend/owned";
import { interestKey } from "@party-stack/ontology-backend/query";
import { schema as s } from "@party-stack/ontology-spec";
import { Runtime } from "@party-stack/runtime";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { deliveryIndex } from "./deliveryIndex.js";
import { fixture } from "./fixture.js";

const owner = s.ontology({
    id: "resumable",
    actionTypes: { finish: s.actionType({ parameters: { id: s.string(), version: s.double() } }) },
    objectTypes: {
        Job: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), wake: s.subscription(), body: s.string() },
        }),
    },
});
const input = s.ontology({
    id: "input",
    objectTypes: {
        Approval: s.objectType({ primaryKey: "id", properties: { id: s.string() } }),
    },
});

it.effect(
    "two thousand sleepers share a single deadline source and only matching listeners run",
    ({ expect }) =>
        Effect.gen(function* () {
            const { open, slot } = yield* fixture();
            const runtime = yield* open;
            yield* Effect.gen(function* () {
                const seen: string[] = [];
                const jobs = yield* makeOwnedBackend({
                    mutators: {
                        finish: (tx, { parameters, id }) =>
                            Effect.gen(function* () {
                                const job = String(parameters.id);
                                const row = yield* tx.get("Job", job);
                                expect(row?.wake).toEqual({ subscriptionId: id });
                                expect(parameters.version).toBe(1);
                                yield* tx.delete("Job", job);
                                seen.push(job);
                            }),
                    },
                    ir: owner,
                    namespace: "jobs",
                    history: { maxCommits: 0 },
                });
                const approvals = yield* makeOwnedBackend({
                    ir: input,
                    namespace: "approvals",
                    history: { maxCommits: 0 },
                });
                const queue = yield* deliveryIndex(jobs, {
                    objectType: "Job",
                    property: "wake",
                    partition: "approvals",
                });
                yield* queue.observe(approvals);
                yield* queue.activate((id, version, handle) =>
                    jobs.applyAction({ id: handle, name: "finish", parameters: { id, version } })
                );
                yield* runtime.scheduler.start;
                yield* jobs.storage.transaction((tx) =>
                    Effect.gen(function* () {
                        const objects = [];
                        for (let i = 0; i < 2000; i++) {
                            const id = String(i);
                            const wake = yield* queue.arm(
                                id,
                                {
                                    version: 1,
                                    deadline: 1000 + i,
                                    interests: [interestKey("Approval", String(i % 1000))],
                                },
                                { claimed: false }
                            );
                            objects.push({ id, wake, body: "long-running step " + id });
                        }
                        yield* tx.append("Job", objects);
                    })
                );
                expect(slot.at).toBe(1000);
                const before = yield* jobs.storage.read((tx) => tx.get("Job", "37"));
                yield* approvals.storage.transaction((tx) => tx.put("Approval", { id: "37" }));
                expect(yield* jobs.storage.read((tx) => tx.get("Job", "37"))).toEqual(before);
                expect(slot.at).toBe(0);
                yield* runtime.scheduler.wake;
                expect(seen.sort()).toEqual(["1037", "37"]);
                expect(slot.at).toBe(1000);
                yield* TestClock.adjust(1000);
                yield* runtime.scheduler.wake;
                expect(seen.at(-1)).toBe("0");
                expect(slot.at).toBe(1001);
            }).pipe(Effect.provideService(Runtime, runtime));
        })
);
