import { it } from "@effect/vitest";
import { defineOntology, Type, membershipCheck, Expression, type TypeDef } from "@party-stack/ontology-spec";
import { Effect, Result, Schema } from "effect";
import { expect } from "vitest";
import * as Memory from "../memory/tables.js";
import { sameType } from "../module/fields.js";
import { compiledModel, makeStorageModel } from "./model.js";
import { makeOntologyStorage } from "./storage.js";

const ir = defineOntology({
    types: [],
    actionTypes: [],
    linkTypes: [],
    functions: [],
    objectTypes: [
        {
            name: "Item",
            displayName: "Item",
            pluralDisplayName: "Items",
            primaryKey: "id",
            properties: [{ name: "id", displayName: "Id", type: Type.string({}) }],
        },
    ],
});

it.effect("a validated model skips signature reads until its own table changes", () =>
    Effect.gen(function* () {
        const tables = yield* Memory.make();
        const model = yield* makeStorageModel({
            namespace: "guard",
            ir,
            schemas: { Item: Schema.Struct({ id: Schema.String }) },
        });
        const item = model.objects.Item;
        const storage = makeOntologyStorage(model, tables);
        const { stamp, signature } = compiledModel(model);
        const decode = stamp.decode;
        let decodes = 0;
        Object.defineProperty(stamp, "decode", {
            value: (encoded: string) => {
                decodes++;
                return decode(encoded);
            },
        });
        yield* storage.put(item, { id: "a" });
        expect((yield* storage.get(item, "a"))?.id).toBe("a");
        const warm = decodes;
        expect(warm).toBeGreaterThan(0);
        for (let i = 0; i < 20; i++) {
            yield* storage.put(item, { id: String(i) });
            expect((yield* storage.get(item, String(i)))?.id).toBe(String(i));
        }
        expect(decodes).toBe(warm);
        // A new service must check the signature itself.
        yield* makeOntologyStorage(model, tables).get(item, "a");
        expect(decodes).toBe(warm + 1);
        yield* tables.put(stamp, "definition", { signature: "changed" });
        expect(yield* Effect.result(storage.get(item, "a"))).toMatchObject({
            _tag: "Failure",
            failure: { reason: { _tag: "DefinitionMismatch" } },
        });
        yield* tables.put(stamp, "definition", { signature });
        expect((yield* storage.get(item, "a"))?.id).toBe("a");
    })
);

it.effect.prop(
    "a cached model agrees with the committed signature after raw replacements and aborts",
    [
        Schema.Array(
            Schema.Struct({ compatible: Schema.Boolean, abort: Schema.Boolean, bulk: Schema.Boolean })
        ).check(Schema.isMinLength(3), Schema.isMaxLength(15)),
    ],
    ([commands]) =>
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const model = yield* makeStorageModel({
                namespace: "guard",
                ir,
                schemas: { Item: Schema.Struct({ id: Schema.String }) },
            });
            const storage = makeOntologyStorage(model, tables);
            const { stamp, signature } = compiledModel(model);
            yield* storage.put(model.objects.Item, { id: "a" });
            let compatible = true;
            for (const step of commands) {
                const value = { signature: step.compatible ? signature : "changed" };
                const outcome = yield* Effect.result(
                    tables.transaction((tx) =>
                        Effect.gen(function* () {
                            if (step.bulk) yield* tx.putMany(stamp, [{ key: "definition", value }]);
                            else yield* tx.put(stamp, "definition", value);
                            expect(
                                Result.isSuccess(yield* Effect.result(storage.get(model.objects.Item, "a")))
                            ).toBe(step.compatible);
                            if (step.abort) return yield* Effect.fail("abort");
                        })
                    )
                );
                expect(Result.isFailure(outcome)).toBe(step.abort);
                if (!step.abort) compatible = step.compatible;
                const read = yield* Effect.result(storage.get(model.objects.Item, "a"));
                if (compatible) expect(Result.getOrThrow(read)).toEqual({ id: "a" });
                else
                    expect(read).toMatchObject({
                        _tag: "Failure",
                        failure: { reason: { _tag: "DefinitionMismatch" } },
                    });
            }
        }),
    { arbitrary: { runs: 60, seed: "model-guard-v1" } }
);

it.effect("object reads with write intent join a writer and reject a read-only snapshot", () =>
    Effect.gen(function* () {
        const model = yield* makeStorageModel({
            namespace: "locking",
            ir,
            schemas: { Item: Schema.Struct({ id: Schema.String }) },
        });
        const storage = makeOntologyStorage(model, yield* Memory.make());
        const item = model.objects.Item;
        const lock = storage.get(item, "shared", { forUpdate: true });
        yield* storage.transaction((tx) =>
            Effect.gen(function* () {
                expect(yield* tx.get(item, "shared", { forUpdate: true })).toBeUndefined();
                yield* tx.put(item, { id: "shared" });
                expect(yield* lock).toEqual({ id: "shared" });
            })
        );
        expect(yield* Effect.isFailure(storage.withReadTransaction(lock))).toBe(true);
        expect(yield* storage.withReadTransaction(storage.get(item, "shared"))).toEqual({ id: "shared" });
    })
);

it.effect("primary-key lookups enforce checked integer and string domains through named references", () =>
    Effect.gen(function* () {
        const compile = (type: TypeDef) =>
            makeStorageModel({
                namespace: "keys",
                ir: {
                    ...ir,
                    types: [{ name: "Key", type }],
                    objectTypes: [
                        {
                            ...ir.objectTypes[0]!,
                            properties: [{ name: "id", displayName: "Id", type: Type.reference("Key") }],
                        },
                    ],
                },
            }).pipe(Effect.map((model) => compiledModel(model).stores.get(model.objects.Item!)!.key));
        const integer = yield* compile(Type.integer({ checks: [membershipCheck([1, 3])] }));
        expect(integer(3)).toBe(3);
        expect(() => integer(2)).toThrow(/check/);
        const text = yield* compile(
            Type.string({ checks: [membershipCheck(["one", "three"])], suggestions: [{ value: "two" }] })
        );
        expect(text("one")).toBe("one");
        expect(() => text("two")).toThrow(/check/);
    })
);

it.effect("migration and storage identity compare check expressions without rearranging literal data", () =>
    Effect.gen(function* () {
        const list = (items: string[], message: string) =>
            Type.list({
                elementType: Type.string({ suggestions: [{ value: "a", label: message }] }),
                checks: [
                    {
                        message,
                        test: Expression.eq({
                            left: Expression.inputReference("value"),
                            right: Expression.literal({ value: items }),
                        }),
                    },
                ],
            });
        const stamp = (type: TypeDef) =>
            makeStorageModel({
                namespace: "checked",
                ir: { ...ir, types: [{ name: "Route", type }] },
            }).pipe(Effect.map((model) => compiledModel(model).signature));
        const before = list(["a", "b"], "old");
        const relabeled = list(["a", "b"], "new");
        const changed = list(["b", "a"], "old");
        expect(sameType(ir, ir, before, relabeled)).toBe(true);
        expect(yield* stamp(before)).toEqual(yield* stamp(relabeled));
        expect(sameType(ir, ir, before, changed)).toBe(false);
        expect(yield* stamp(before)).not.toEqual(yield* stamp(changed));
        const struct = (allowed: boolean) =>
            Type.struct({ fields: [], checks: [{ test: Expression.literal({ value: allowed }) }] });
        expect(sameType(ir, ir, struct(true), struct(false))).toBe(false);
    })
);
