import { it } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vite-plus/test";
import { withProgress } from "./progress.js";

it.effect("drains runnable fibers without firing future timers", () =>
    withProgress((progress) =>
        Effect.gen(function* () {
            let turns = 0;
            const task = yield* Effect.gen(function* () {
                for (let i = 0; i < 32; i++) {
                    yield* Effect.yieldNow;
                    turns++;
                }
                yield* Effect.sleep(500);
                turns++;
            }).pipe(Effect.forkScoped);
            yield* progress;
            expect(turns).toBe(32);
            yield* TestClock.adjust(500);
            yield* Fiber.join(task);
            expect(turns).toBe(33);
        })
    )
);

it.effect("leaves continuously runnable work for the next simulated instant", () =>
    withProgress((progress) =>
        Effect.gen(function* () {
            let turns = 0;
            const task = yield* Effect.forever(
                Effect.gen(function* () {
                    turns++;
                    yield* Effect.yieldNow;
                })
            ).pipe(Effect.forkScoped);
            yield* progress;
            const first = turns;
            expect(first).toBeGreaterThan(1);
            yield* progress;
            expect(turns).toBeGreaterThan(first);
            yield* Fiber.interrupt(task);
        })
    )
);
