import { Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import { expect, test } from "vite-plus/test";
import { makeProcessAlarm } from "./Alarm.js";
import { RuntimeError } from "./Runtime.js";

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
    Effect.runPromise(Effect.scoped(effect).pipe(Effect.provide(TestClock.layer())));
const advance = (ms: number) =>
    TestClock.adjust(ms).pipe(Effect.andThen(Effect.yieldNow.pipe(Effect.repeat({ times: 20 }))));

test("replacing and clearing the slot cancels older deadlines", () =>
    run(
        Effect.gen(function* () {
            const alarm = yield* makeProcessAlarm();
            let calls = 0;
            yield* alarm.onWake(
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
            const alarm = yield* makeProcessAlarm();
            let finished = 0;
            yield* alarm.onWake(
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

test("only one wake handler owns the alarm, including during failed acquisition", () =>
    run(
        Effect.gen(function* () {
            const alarm = yield* makeProcessAlarm();
            const first = yield* Scope.make();
            let calls = 0;
            yield* alarm
                .onWake(
                    Effect.sync(() => {
                        calls++;
                    })
                )
                .pipe(Scope.provide(first));
            expect(yield* Effect.result(alarm.onWake(Effect.void))).toMatchObject({ _tag: "Failure" });
            yield* alarm.set(1000);
            yield* advance(1000);
            expect(calls).toBe(1);
            yield* Scope.close(first, Exit.void);
            yield* alarm.onWake(
                Effect.sync(() => {
                    calls += 10;
                })
            );
            yield* alarm.set(2000);
            yield* advance(1000);
            expect(calls).toBe(11);
        })
    ));

test("releasing a handler stops its retries without invoking the new handler", () =>
    run(
        Effect.gen(function* () {
            const alarm = yield* makeProcessAlarm();
            const first = yield* Scope.make();
            let attempts = 0;
            yield* alarm
                .onWake(
                    Effect.suspend(() => {
                        attempts++;
                        return Effect.fail(new RuntimeError({ operation: "wake", cause: "offline" }));
                    })
                )
                .pipe(Scope.provide(first));
            yield* alarm.set(1000);
            yield* advance(1000);
            expect(attempts).toBe(1);
            yield* Scope.close(first, Exit.void);
            yield* alarm.onWake(
                Effect.sync(() => {
                    attempts += 10;
                })
            );
            yield* advance(2000);
            expect(attempts).toBe(1);
        })
    ));

test("invalid deadlines leave the existing alarm intact", () =>
    run(
        Effect.gen(function* () {
            const alarm = yield* makeProcessAlarm();
            yield* alarm.set(1000);
            for (const at of [NaN, Infinity, -1, 0.5]) {
                expect(yield* Effect.result(alarm.set(at))).toMatchObject({ _tag: "Failure" });
                expect(yield* alarm.get).toBe(1000);
            }
        })
    ));
