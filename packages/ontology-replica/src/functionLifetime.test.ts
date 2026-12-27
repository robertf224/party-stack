import { it } from "@effect/vitest";
import { ownedFixture } from "@party-stack/ontology-backend/testing";
import { schema as s } from "@party-stack/ontology-spec";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Deferred, Effect, Exit, Fiber, Scope, Stream } from "effect";
import { expect } from "vitest";
import { makeReplica } from "./service.js";

const ir = s.ontology({
    functions: { events: s.functionSignature({ parameters: {}, returnType: s.stream(s.string()) }) },
});

it.effect("closing the replica interrupts a blocked pull even when the producer ignores abort signals", () =>
    Effect.gen(function* () {
        const parent = yield* Scope.make();
        const entered = yield* Deferred.make<void>();
        const trace: string[] = [];
        const backend = yield* ownedFixture({
            namespace: "origin",
            ir,
            tables: yield* Memory.make(),
            mutators: {},
        });
        const replica = yield* Scope.provide(
            makeReplica({
                namespace: "consumer",
                ir,
                tables: yield* Memory.make(),
                live: false,
                backend: {
                    ...backend,
                    streamFunction: () =>
                        Stream.concat(
                            Stream.succeed("ready"),
                            Stream.fromEffect(
                                Deferred.succeed(entered, undefined).pipe(
                                    Effect.andThen(Effect.never),
                                    Effect.ensuring(Effect.sync(() => trace.push("interrupted")))
                                )
                            )
                        ),
                },
            }),
            parent
        );
        const read = yield* replica.streamFunction("events", {}).pipe(
            Stream.runForEach((value) =>
                Effect.sync(() => {
                    trace.push(String(value));
                })
            ),
            Effect.forkScoped
        );
        yield* Deferred.await(entered);
        expect(trace.slice()).toEqual(["ready"]);
        yield* Scope.close(parent, Exit.void);
        yield* Effect.yieldNow;
        expect(trace.slice()).toEqual(["ready", "interrupted"]);
        expect(Exit.isFailure(yield* Fiber.await(read))).toBe(true);
    })
);
