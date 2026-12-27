import { it } from "@effect/vitest";
import { schema as s } from "@party-stack/ontology-spec";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Effect, Schema, Stream } from "effect";
import { expect } from "vitest";
import { ownedFixture } from "./testing.js";
import type { FunctionReader } from "./owned.js";

const ir = s.ontology({
    objectTypes: { Note: s.objectType({ primaryKey: "id", properties: { id: s.string() } }) },
    functions: {
        remote: s.functionSignature({ parameters: {}, returnType: s.string() }),
        local: s.functionSignature({ parameters: {}, returnType: s.integer() }),
        tokens: s.functionSignature({ parameters: {}, returnType: s.stream(s.integer()) }),
    },
});

it.effect.prop(
    "read scopes start on demand, close before yielding, and expire with the consumer",
    [Schema.Array(Schema.Boolean).check(Schema.isMinLength(1), Schema.isMaxLength(8))],
    ([reads]) =>
        Effect.gen(function* () {
            let transactions = 0;
            let active = 0;
            let closed = false;
            let borrowed: FunctionReader | undefined;
            const tables = yield* Memory.make();
            const backend = yield* ownedFixture({
                ir,
                namespace: "lazy",
                tables: {
                    ...tables,
                    read: (body) =>
                        tables.read((tx) =>
                            Effect.gen(function* () {
                                active++;
                                transactions++;
                                return yield* body(tx).pipe(
                                    Effect.ensuring(
                                        Effect.sync(() => {
                                            active--;
                                        })
                                    )
                                );
                            })
                        ),
                },
                functions: {
                    remote: () =>
                        Effect.sync(() => {
                            expect(active).toBe(0);
                            return "ok";
                        }),
                    local: (reader) =>
                        reader.snapshot((tx) =>
                            Effect.gen(function* () {
                                expect(active).toBe(1);
                                yield* tx.get("Note", "one");
                                yield* tx.get("Note", "two");
                                return active;
                            })
                        ),
                    tokens: (reader) =>
                        Stream.fromIterable([...reads, true]).pipe(
                            Stream.mapEffect((query, index) =>
                                Effect.gen(function* () {
                                    borrowed = reader;
                                    expect(active).toBe(0);
                                    if (query) yield* reader.get("Note", "one");
                                    return index;
                                })
                            ),
                            Stream.ensuring(
                                Effect.sync(() => {
                                    closed = true;
                                })
                            )
                        ),
                },
            });
            transactions = 0;
            expect(yield* backend.executeFunction("remote", {})).toBe("ok");
            expect(transactions).toBe(0);
            expect(yield* backend.executeFunction("local", {})).toBe(1);
            expect(transactions).toBe(1);
            const result = yield* backend.streamFunction!("tokens", {}).pipe(
                Stream.tap(() => Effect.sync(() => expect(active).toBe(0))),
                Stream.take(reads.length),
                Stream.runCollect
            );
            expect(result).toEqual(reads.map((_, i) => i));
            expect(transactions).toBe(1 + reads.filter(Boolean).length);
            expect(closed).toBe(true);
            expect((yield* Effect.flip(borrowed!.get("Note", "one"))).kind).toBe("SessionExpired");
            expect((yield* Effect.flip(backend.executeFunction("tokens", {}))).kind).toBe("InvalidRequest");
            expect((yield* Effect.flip(Stream.runDrain(backend.streamFunction!("remote", {})))).kind).toBe(
                "InvalidRequest"
            );
        }).pipe(Effect.scoped)
);
