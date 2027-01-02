import { it } from "@effect/vitest";
import { Effect, Fiber, Stream } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";
import { BackendError } from "./errors.js";
import { acquirePoll, makeQueryCheck } from "./poll.js";
import { planQueryPoll, objectDocument } from "./query.js";
import { objectSubset } from "./subset.js";

const error = (kind: "Unavailable" | "Forbidden" | "Unauthenticated") =>
    new BackendError({ operation: "check", kind, retryable: kind === "Unavailable", message: kind });

it.effect("a failed, unknown or timed out version is inconclusive, a denied version is terminal", () =>
    Effect.gen(function* () {
        let response: Effect.Effect<string | undefined, BackendError> = Effect.succeed("a");
        const check = yield* makeQueryCheck({ intervalMs: 100, version: Effect.suspend(() => response) });
        let wakes = 0;
        const stream = yield* acquirePoll(100, 500, check);
        const owner = yield* Effect.forkChild(
            Stream.runForEach(stream, () =>
                Effect.sync(() => {
                    wakes++;
                })
            ).pipe(Effect.result)
        );
        yield* TestClock.adjust(100);
        expect(wakes).toBe(0);
        response = Effect.fail(error("Unavailable"));
        yield* TestClock.adjust(100);
        expect(wakes).toBe(1);
        response = Effect.succeed(undefined);
        yield* TestClock.adjust(100);
        expect(wakes).toBe(2);
        response = Effect.never;
        yield* TestClock.adjust(200);
        expect(wakes).toBe(3);
        response = Effect.succeed("a");
        yield* TestClock.adjust(100);
        expect(wakes).toBe(4);
        response = Effect.fail(error("Forbidden"));
        yield* TestClock.adjust(100);
        expect(yield* Fiber.join(owner)).toMatchObject({ _tag: "Failure", failure: { kind: "Forbidden" } });
        expect(yield* Effect.result(acquirePoll(100, 500, check))).toMatchObject({
            _tag: "Failure",
            failure: { kind: "Forbidden" },
        });
        response = Effect.fail(error("Unauthenticated"));
        expect(yield* Effect.result(acquirePoll(100, 500, check))).toMatchObject({
            _tag: "Failure",
            failure: { kind: "Unauthenticated" },
        });
    })
);
it.effect("explicit refresh settings override checks, bad intervals fail before reading", () =>
    Effect.gen(function* () {
        for (const intervalMs of [-1, 0, 99, Infinity, NaN]) {
            const invalid = yield* Effect.result(
                makeQueryCheck({ intervalMs, version: Effect.die("unexpected") })
            );
            expect(invalid).toMatchObject({ _tag: "Failure", failure: { kind: "InvalidConfiguration" } });
        }
        const doc = objectDocument(objectSubset("Task"));
        const backend = { check: () => ({ intervalMs: 100, version: Effect.die("overridden check") }) };
        expect(planQueryPoll(backend, doc, { pollIntervalMs: false })).toBeUndefined();
        const acquired = planQueryPoll(backend, doc, { pollIntervalMs: 200 })!;
        expect(acquired.checked).toBe(false);
        const worker = yield* Effect.forkChild(Stream.runHead(yield* acquired.acquire));
        yield* TestClock.adjust(200);
        expect(yield* Fiber.join(worker)).toMatchObject({ _tag: "Some" });
    })
);
