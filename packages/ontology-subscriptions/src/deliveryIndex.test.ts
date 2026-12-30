import { it } from "@effect/vitest";
import { makeOwnedBackend } from "@party-stack/ontology-backend/owned";
import { interestKey } from "@party-stack/ontology-backend/query";
import { schema as s } from "@party-stack/ontology-spec";
import { subscribe } from "@party-stack/ontology-spec/program";
import { Runtime } from "@party-stack/runtime";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { deliverPrivate } from "./delivery.js";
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

it.effect("only the current private receipt may exchange its actionType and save the handle", ({ expect }) =>
    Effect.gen(function* () {
        const runtime = yield* (yield* fixture()).open;
        const ir = s.ontology({
            id: "receipts",
            objectTypes: {
                Receipt: s.objectType({
                    primaryKey: "id",
                    properties: { id: s.string(), wake: s.subscription() },
                }),
            },
            actionTypes: ({ createObject }) => ({
                accept: s.actionType({
                    parameters: { id: s.string(), delivery: s.string() },
                    program: ({ id, delivery }) => [
                        createObject("Receipt", { id, wake: subscribe(delivery) }),
                    ],
                }),
            }),
        });
        yield* Effect.gen(function* () {
            const jobs = yield* makeOwnedBackend({ ir, namespace: "receipts" });
            const queue = yield* deliveryIndex(jobs, {
                objectType: "Receipt",
                property: "wake",
                partition: "private",
            });
            const pending = { next: { version: 0, deadline: 42 }, options: { claimed: false, fresh: true } };
            const issue = (save: Parameters<typeof queue.issue>[3]) =>
                runtime.tables.withTransaction(queue.issue("a", pending, "save", save));
            const accept = (delivery: string, operation: string, id = "a") =>
                deliverPrivate(jobs, {
                    id: operation,
                    name: "accept",
                    parameters: { id, delivery },
                });
            const row = jobs.storage.read((tx) => tx.get("Receipt", "a"));
            expect(yield* Effect.isFailure(issue((actionType) => accept(actionType, "foreign")))).toBe(true);
            expect(yield* Effect.isFailure(issue((_, op) => accept("forged", op)))).toBe(true);
            expect(yield* Effect.isFailure(issue((actionType, op) => accept(actionType, op, "other")))).toBe(
                true
            );
            expect(
                yield* Effect.isFailure(
                    issue(() =>
                        jobs.storage.inTransaction((tx) =>
                            tx.put("Receipt", { id: "a", wake: { subscriptionId: "injected" } })
                        )
                    )
                )
            ).toBe(true);
            expect(yield* Effect.isFailure(issue(() => Effect.void))).toBe(true);
            let leaked: ReturnType<typeof accept> | undefined;
            const aborted = runtime.tables.withTransaction(
                queue
                    .issue("a", pending, "save", (actionType, op) => {
                        leaked = accept(actionType, op);
                        return leaked;
                    })
                    .pipe(Effect.andThen(Effect.fail("abort")))
            );
            expect(yield* Effect.result(aborted)).toMatchObject({ _tag: "Failure", failure: "abort" });
            // Replaying the exact request outside its scope has no authority,
            // even though rollback also removed the action receipt.
            expect(yield* Effect.isFailure(leaked!)).toBe(true);
            expect(yield* row).toBeUndefined();
            expect(yield* queue.lookup("a")).toBeUndefined();
            expect(yield* jobs.storage.read((tx) => tx.get("Receipt", "other"))).toBeUndefined();
            const id = yield* issue(accept);
            expect(yield* row).toEqual({ id: "a", wake: { subscriptionId: id } });
            expect(yield* queue.lookup("a")).toMatchObject({ subscriptionId: id, managedAt: 42 });
        }).pipe(Effect.provideService(Runtime, runtime));
    })
);
