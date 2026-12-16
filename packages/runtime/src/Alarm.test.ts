import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { afterCommit, beforeCommit } from "@party-stack/ontology-storage/tables";
import { Deferred, Effect, Fiber, type Scope } from "effect";
import { TestClock } from "effect/testing";
import { expect, test } from "vite-plus/test";
import { makeProcessAlarm, type Alarm } from "./Alarm.js";
import { RuntimeError } from "./Runtime.js";

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
    Effect.runPromise(Effect.scoped(effect).pipe(Effect.provide(TestClock.layer())));
const advance = (ms: number) =>
    TestClock.adjust(ms).pipe(Effect.andThen(Effect.yieldNow.pipe(Effect.repeat({ times: 20 }))));

test("replacing and clearing the slot cancels older deadlines", () =>
    run(
        Effect.gen(function* () {
            let calls = 0;
            const alarm = yield* makeProcessAlarm(
                Effect.sync(() => {
                    calls++;
                })
            );
            yield* alarm.set(1000);
            yield* advance(500);
            yield* alarm.set(2000);
            yield* advance(500);
            expect(calls).toBe(0);
            expect(yield* alarm.get).toBe(2000);
            yield* alarm.set(null);
            yield* advance(2000);
            expect(calls).toBe(0);
            expect(yield* alarm.get).toBeNull();
        })
    ));

test("a wake may set its next alarm without interrupting itself", () =>
    run(
        Effect.gen(function* () {
            let finished = 0;
            const alarm: Alarm = yield* makeProcessAlarm(
                Effect.gen(function* () {
                    expect(yield* alarm.get).toBeNull();
                    yield* alarm.set(2000);
                    yield* Effect.sleep(10);
                    finished++;
                })
            );
            yield* alarm.set(1000);
            yield* advance(1010);
            expect(finished).toBe(1);
            expect(yield* alarm.get).toBe(2000);
        })
    ));

test("releasing a process alarm stops retries and outstanding timers", () =>
    run(
        Effect.gen(function* () {
            let attempts = 0;
            yield* Effect.scoped(
                Effect.gen(function* () {
                    const alarm = yield* makeProcessAlarm(
                        Effect.suspend(() => {
                            attempts++;
                            return Effect.fail(new RuntimeError({ operation: "wake", cause: "offline" }));
                        })
                    );
                    expect(alarm.guarantee).toBe("while-running");
                    yield* alarm.set(1000);
                    yield* advance(1000);
                    expect(attempts).toBe(1);
                    yield* alarm.set(3000);
                })
            );
            yield* advance(4000);
            expect(attempts).toBe(1);
        })
    ));

test("invalid deadlines leave the existing alarm intact", () =>
    run(
        Effect.gen(function* () {
            const alarm = yield* makeProcessAlarm(Effect.void);
            yield* alarm.set(1000);
            for (const at of [NaN, Infinity, -1, 0.5]) {
                expect(yield* Effect.result(alarm.set(at))).toMatchObject({ _tag: "Failure" });
                expect(yield* alarm.get).toBe(1000);
            }
        })
    ));

test("a process timer only observes commits, even when a later participant fails", () =>
    run(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            let calls = 0;
            const alarm = yield* makeProcessAlarm(
                Effect.sync(() => {
                    calls++;
                }),
                tables
            );
            yield* tables.withTransaction(alarm.set(200));
            const failed = yield* Effect.result(
                tables.withTransaction(
                    Effect.gen(function* () {
                        yield* alarm.set(10);
                        expect(yield* alarm.get).toBe(200);
                        yield* beforeCommit(tables, Effect.fail("abort"));
                    })
                )
            );
            expect(failed._tag).toBe("Failure");
            yield* advance(10);
            expect(calls).toBe(0);
            expect(yield* alarm.get).toBe(200);
            yield* advance(190);
            expect(calls).toBe(1);
        })
    ));

test("delayed process notifications cannot undo a newer cancellation", () =>
    run(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const alarm = yield* makeProcessAlarm(Effect.void, tables);
            const entered = yield* Deferred.make<void>();
            const resume = yield* Deferred.make<void>();
            const first = yield* Effect.forkChild(
                tables.withTransaction(
                    Effect.gen(function* () {
                        yield* afterCommit(
                            tables,
                            Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(resume)))
                        );
                        yield* alarm.set(500);
                    })
                )
            );
            yield* Deferred.await(entered);
            yield* tables.withTransaction(alarm.set(null));
            yield* Deferred.succeed(resume, undefined);
            yield* Fiber.join(first);
            expect(yield* alarm.get).toBeNull();
        })
    ));
