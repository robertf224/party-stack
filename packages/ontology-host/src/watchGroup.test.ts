import { it } from "@effect/vitest";
import { BackendError } from "@party-stack/ontology-backend";
import { objectDocument } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { Deferred, Effect, Exit, Fiber, Scope, Stream } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vite-plus/test";
import { guestWatches, watchGroup } from "./watchGroup.js";

const doc = objectDocument(objectSubset("Message"));
const unavailable = () =>
    new BackendError({ operation: "test", kind: "Unavailable", message: "disconnected", retryable: true });

it.live("a silent pull never monopolizes the guest. Each listener makes progress and owns its scope", () =>
    Effect.gen(function* () {
        let activations = 0;
        let acquired = 0;
        let released = 0;
        let reads = 0;
        const pending = yield* Deferred.make<void>();
        const slow = Effect.gen(function* () {
            yield* Deferred.succeed(pending, undefined);
            return yield* Effect.never;
        });
        const start = yield* watchGroup((next) =>
            Stream.suspend(() => {
                activations++;
                return guestWatches(
                    {
                        watch: () =>
                            Effect.gen(function* () {
                                const first = ++acquired === 1;
                                yield* Effect.addFinalizer(() =>
                                    Effect.sync(() => {
                                        released++;
                                    })
                                );
                                return first
                                    ? Stream.fromEffect(slow)
                                    : Stream.fromEffectRepeat(
                                          Effect.sleep(1).pipe(
                                              Effect.andThen(() =>
                                                  Effect.sync(() => {
                                                      reads++;
                                                      return reads % 2 ? ("reset" as const) : undefined;
                                                  })
                                              )
                                          )
                                      );
                            }),
                    },
                    next
                ).pipe(Stream.mapError(unavailable));
            })
        );
        const first = yield* Scope.fork(yield* Effect.scope);
        const stream = yield* Scope.provide(start(doc), first);
        const waiting = yield* Stream.runHead(stream).pipe(Effect.forkScoped);
        yield* Deferred.await(pending);
        for (let i = 0; i < 8; i++) {
            yield* Effect.scoped(
                Effect.gen(function* () {
                    const fast = yield* start(doc);
                    expect(reads).toBe(i * 2);
                    expect(yield* fast.pipe(Stream.take(2), Stream.runCollect)).toEqual(["reset", undefined]);
                    expect(reads).toBe(i * 2 + 2);
                })
            );
            expect(waiting.pollUnsafe()).toBeUndefined();
        }
        expect(activations).toBe(1);
        yield* Scope.close(first, Exit.void);
        yield* Fiber.await(waiting);
        expect(released).toBe(acquired);
        yield* Effect.scoped(start(doc));
        expect(activations).toBe(2);
        expect(released).toBe(acquired);
    }).pipe(Effect.scoped, Effect.timeout(3000))
);

it.live("broken protocol frames fail all borrowers and a new borrower can restart before they close", () =>
    Effect.gen(function* () {
        let generations = 0;
        const start = yield* watchGroup((next) =>
            Stream.unwrap(
                Effect.gen(function* () {
                    if (++generations === 1) {
                        const a = yield* next;
                        return Stream.concat(
                            Stream.make({ id: a.id, kind: "ready" }),
                            Stream.fromEffect(
                                next.pipe(Effect.as({ id: a.id, kind: "reset" as const, leak: "raw data" }))
                            )
                        );
                    }
                    return guestWatches(
                        { watch: () => Effect.succeed(Stream.make(undefined, "reset" as const)) },
                        next
                    ).pipe(Stream.mapError(unavailable));
                })
            )
        );
        const first = yield* start(doc);
        expect((yield* Effect.flip(Stream.runHead(first))).kind).toBe("InvalidResponse");
        const next = yield* start(doc);
        expect(yield* Stream.runCollect(next)).toEqual([undefined, "reset"]);
        expect(generations).toBe(2);
    }).pipe(Effect.scoped, Effect.timeout(3000))
);

it.live("a listener failing to register or ending normally cannot terminate a sibling", () =>
    Effect.gen(function* () {
        let count = 0;
        const start = yield* watchGroup((next) =>
            guestWatches(
                {
                    watch: () =>
                        ++count === 2
                            ? Effect.fail(unavailable())
                            : Effect.succeed(Stream.make("reset" as const)),
                },
                next
            ).pipe(Stream.mapError(unavailable))
        );
        const first = yield* start(doc);
        expect((yield* Effect.flip(start(doc))).kind).toBe("Unavailable");
        expect(yield* Stream.runCollect(yield* start(doc))).toEqual(["reset"]);
        expect(yield* Stream.runCollect(first)).toEqual(["reset"]);
    }).pipe(Effect.scoped, Effect.timeout(3000))
);

it.effect("a silent guest cannot hold an opening request forever or take over a later registration", () =>
    Effect.gen(function* () {
        let attempts = 0;
        const registered = yield* Deferred.make<void>();
        const start = yield* watchGroup((next) =>
            ++attempts === 1
                ? Stream.fromEffect(
                      Effect.gen(function* () {
                          yield* next;
                          yield* Deferred.succeed(registered, undefined);
                          return yield* Effect.never;
                      })
                  )
                : guestWatches({ watch: () => Effect.succeed(Stream.make("reset" as const)) }, next).pipe(
                      Stream.mapError(unavailable)
                  )
        );
        const waiting = yield* Effect.flip(start(doc)).pipe(Effect.forkScoped);
        yield* Deferred.await(registered);
        yield* TestClock.adjust(31_000);
        expect((yield* Fiber.join(waiting)).kind).toBe("Unavailable");
        const ready = yield* start(doc);
        yield* TestClock.adjust(60_000);
        expect(yield* Stream.runCollect(ready)).toEqual(["reset"]);
        expect(attempts).toBe(2);
    }).pipe(Effect.scoped)
);
