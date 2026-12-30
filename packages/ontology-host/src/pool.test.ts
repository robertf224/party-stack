import { it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vite-plus/test";
import { failure } from "./deployments.js";
import { makeInstancePool } from "./pool.js";

it.effect("an interrupted waiter cannot let a late activation outlive deletion", () =>
    Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const history: string[] = [];
        const pool = yield* makeInstancePool((key) =>
            Effect.gen(function* () {
                if (key === "red") {
                    yield* Deferred.succeed(started, undefined);
                    yield* Effect.sleep(20);
                }
                history.push("open " + key);
                yield* Effect.addFinalizer(() =>
                    Effect.sync(() => {
                        history.push("close " + key);
                    })
                );
                return key;
            })
        );
        const pending = yield* Effect.forkScoped(Effect.scoped(pool.get("red")));
        yield* Deferred.await(started);
        yield* Fiber.interrupt(pending);
        const wipe = yield* Effect.forkScoped(
            pool.invalidate(
                "red",
                Effect.sync(() => {
                    history.push("wipe red");
                })
            )
        );
        yield* TestClock.adjust(5);
        expect(yield* Effect.scoped(pool.get("blue"))).toBe("blue");
        expect(history).toEqual(["open blue"]);
        yield* TestClock.adjust(15);
        yield* Fiber.join(wipe);
        expect(history).toEqual(["open blue", "open red", "close red", "wipe red"]);
    })
);

it.effect("a failed open closes partial resources before a retry even within one scope", () =>
    Effect.gen(function* () {
        let active = 0;
        let fail = true;
        const pool = yield* makeInstancePool(() =>
            Effect.gen(function* () {
                active++;
                yield* Effect.addFinalizer(() =>
                    Effect.sync(() => {
                        active--;
                    })
                );
                if (fail) return yield* failure("Unavailable", "busy");
                return active;
            })
        );
        expect(yield* Effect.isFailure(pool.get("doc"))).toBe(true);
        expect(active).toBe(0);
        fail = false;
        expect(yield* pool.get("doc")).toBe(1);
        yield* pool.invalidate("doc");
        expect(active).toBe(0);
        expect(yield* pool.get("doc")).toBe(1);
    })
);

it.effect.prop(
    "reads progress while other keys are repeatedly evicted, and a key opens once per generation",
    [Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5 }))],
    ([latency]) =>
        Effect.gen(function* () {
            const opened = new Map<string, number>();
            const pool = yield* makeInstancePool((key) =>
                Effect.gen(function* () {
                    yield* Effect.sleep(latency);
                    const count = (opened.get(key) ?? 0) + 1;
                    opened.set(key, count);
                    return count;
                })
            );
            let evictions = 0;
            const churn = yield* Effect.forkScoped(
                Effect.forever(
                    Effect.gen(function* () {
                        yield* Effect.scoped(pool.get("changing"));
                        yield* pool.invalidate("changing");
                        evictions++;
                    })
                )
            );
            const readers = yield* Effect.forkScoped(
                Effect.all(
                    Array.from({ length: 8 }, () => Effect.scoped(pool.get("reader"))),
                    { concurrency: "unbounded" }
                )
            );
            yield* TestClock.adjust(latency * 4 + 1);
            expect(evictions).toBeGreaterThanOrEqual(3);
            expect(readers.pollUnsafe()).toBeDefined();
            expect(yield* Fiber.join(readers)).toEqual(Array(8).fill(1));
            expect(yield* pool.get("reader")).toBe(1);
            yield* Fiber.interrupt(churn);
        }),
    { arbitrary: { runs: 8, seed: "independent-owners" } }
);

it.effect("an interrupted wipe finishes before the next borrower can open that key", () =>
    Effect.gen(function* () {
        const history: string[] = [];
        const started = yield* Deferred.make<void>();
        const pool = yield* makeInstancePool((key) => Effect.sync(() => history.push("open " + key)));
        yield* pool.get("red");
        const wipe = yield* Effect.forkScoped(
            pool.invalidate(
                "red",
                Effect.gen(function* () {
                    yield* Deferred.succeed(started, undefined);
                    yield* Effect.sleep(10);
                    history.push("wipe red");
                })
            )
        );
        yield* Deferred.await(started);
        const cancellation = yield* Effect.forkScoped(Fiber.interrupt(wipe));
        yield* TestClock.adjust(1);
        const pending = yield* Effect.forkScoped(Effect.scoped(pool.get("red")));
        yield* TestClock.adjust(2);
        expect(history).toEqual(["open red"]);
        yield* TestClock.adjust(10);
        yield* Fiber.join(cancellation);
        yield* Fiber.join(pending);
        expect(history).toEqual(["open red", "wipe red", "open red"]);
    })
);

it.effect("addresses are value snapshots, including access scope, instance id type and binding", () =>
    Effect.gen(function* () {
        type Address = { user: string; target: { id: string | number; grant?: string } };
        let opens = 0;
        const closed: number[] = [];
        const pool = yield* makeInstancePool(
            (key: Address) =>
                Effect.gen(function* () {
                    const order = ++opens;
                    yield* Effect.addFinalizer(() =>
                        Effect.sync(() => {
                            closed.push(order);
                        })
                    );
                    return { key, order };
                }),
            { idleRetentionMs: 25 }
        );
        const a = { user: "me", target: { id: "7", grant: "x" } };
        const same = { target: { grant: "x", id: "7" }, user: "me" };
        const instance = yield* pool.get(a);
        a.user = "stranger";
        a.target.id = "9";
        expect(instance.key).toEqual(same);
        expect(yield* pool.get(same)).toBe(instance);
        expect(yield* pool.get({ ...same, user: "other" })).not.toBe(instance);
        expect(yield* pool.get({ ...same, target: { ...same.target, grant: "y" } })).not.toBe(instance);
        expect(yield* pool.get({ ...same, target: { ...same.target, id: 7 } })).not.toBe(instance);
        const absent = yield* pool.get({ ...same, target: { id: "7" } });
        expect(yield* pool.get({ ...same, target: { id: "7", grant: undefined } })).not.toBe(absent);
        expect(opens).toBe(6);
        yield* pool.invalidate(same);
        expect(closed).toEqual([1]);
        expect(yield* pool.get(same)).not.toBe(instance);
        expect(opens).toBe(7);
    })
);
it.effect("an invalid instance address never aliases a valid entry or reaches the opener", () =>
    Effect.gen(function* () {
        let opens = 0;
        const pool = yield* makeInstancePool((_key: object) => Effect.sync(() => ++opens));
        const bad: Record<string, unknown> = {};
        bad.ref = bad;
        for (const address of [bad, { token: () => 1 }, { user: Symbol("unresolved") }]) {
            expect((yield* Effect.flip(pool.get(address))).kind).toBe("InvalidRequest");
            expect((yield* Effect.flip(pool.invalidate(address))).kind).toBe("InvalidRequest");
        }
        expect(opens).toBe(0);
    })
);
