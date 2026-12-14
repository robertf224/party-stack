import { Effect, type Scope } from "effect";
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
