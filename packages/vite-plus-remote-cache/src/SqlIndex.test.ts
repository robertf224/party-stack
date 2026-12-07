import { assert, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { makeMemoryIndex } from "./Memory.js";
import type { IndexSettings, Lookup } from "./SqlIndex.js";

/*
 * Model-based check of the index: random stores, clock moves and collections against a
 * plain in-memory oracle of the protocol's rules. After every step, every key pair must
 * look the same in both.
 */

const HOUR = 60 * 60 * 1000;
const settings: IndexSettings = {
    entriesPerKey: 2,
    retentionMs: 48 * HOUR,
    retiredGraceMs: HOUR / 6,
    maxBytes: 12,
    maxEntries: 6,
};
const KEYS = [0, 1, 2, 3];

const Operation = Schema.Union([
    Schema.Struct({
        kind: Schema.Literal("store"),
        key: Schema.Literals(KEYS),
        secondaryKey: Schema.Literals(KEYS),
        bytes: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 })),
    }),
    Schema.Struct({ kind: Schema.Literal("advance"), hours: Schema.Literals([0, 1, 30, 60]) }),
    Schema.Struct({ kind: Schema.Literal("collect") }),
]);
const Scenario = Schema.Array(Operation).check(Schema.isMinLength(1), Schema.isMaxLength(40));

interface Generation {
    readonly id: string;
    readonly key: number;
    readonly seq: number;
    readonly bytes: number;
    readonly storedAt: number;
    retiredAt: number | undefined;
}

const makeOracle = () => {
    const generations: Generation[] = [];
    const associations = new Map<number, number>();
    let seq = 0;
    const live = () => generations.filter((g) => g.retiredAt === undefined);
    const visible = (now: number) => live().filter((g) => g.storedAt > now - settings.retentionMs);
    return {
        store(id: string, key: number, secondaryKey: number, bytes: number, now: number) {
            generations.push({ id, key, seq: ++seq, bytes, storedAt: now, retiredAt: undefined });
            associations.set(secondaryKey, key);
            const ofKey = live()
                .filter((g) => g.key === key)
                .sort((a, b) => b.seq - a.seq);
            for (const g of ofKey.slice(settings.entriesPerKey)) g.retiredAt = now;
            for (const g of live().sort((a, b) => a.seq - b.seq)) {
                const current = live();
                const over =
                    current.reduce((sum, x) => sum + x.bytes, 0) > settings.maxBytes ||
                    current.length > settings.maxEntries;
                if (!over) break;
                if (g.id !== id) g.retiredAt = now;
            }
        },
        collect(now: number) {
            for (const g of live())
                if (g.storedAt <= now - settings.retentionMs) g.retiredAt = now - settings.retiredGraceMs;
            const doomed = generations.filter(
                (g) => g.retiredAt !== undefined && g.retiredAt <= now - settings.retiredGraceMs
            );
            for (const g of doomed) generations.splice(generations.indexOf(g), 1);
            for (const key of new Set(doomed.map((g) => g.key)))
                if (!generations.some((g) => g.key === key))
                    for (const [secondary, target] of associations)
                        if (target === key) associations.delete(secondary);
        },
        lookup(key: number, secondaryKey: number, now: number): string {
            const exact = visible(now)
                .filter((g) => g.key === key)
                .sort((a, b) => b.seq - a.seq)
                .slice(0, settings.entriesPerKey);
            if (exact.length > 0) return `exact:${exact.map((g) => g.id).join(",")}`;
            const target = associations.get(secondaryKey);
            if (target !== undefined && visible(now).some((g) => g.key === target))
                return `fallback:${target}`;
            return "miss";
        },
    };
};

const describe = (lookup: Lookup | undefined): string => {
    if (lookup === undefined) return "miss";
    if (lookup.kind === "fallback") return `fallback:${lookup.key[0]}`;
    return `exact:${lookup.entries.map((entry) => entry.blobId).join(",")}`;
};

const run = (scenario: typeof Scenario.Type) =>
    Effect.gen(function* () {
        const index = yield* makeMemoryIndex;
        const oracle = makeOracle();
        let now = 1_000_000;
        let next = 0;
        for (const [step, operation] of scenario.entries()) {
            if (operation.kind === "store") {
                const id = `g${next++}`;
                yield* index.publish(
                    {
                        id,
                        key: Uint8Array.of(operation.key),
                        secondaryKey: Uint8Array.of(operation.secondaryKey),
                        value: new Uint8Array(),
                        valueObject: null,
                        // The blob ID names the generation, so lookups show which entries they return.
                        blobId: id,
                        bytes: operation.bytes,
                    },
                    now,
                    settings
                );
                oracle.store(id, operation.key, operation.secondaryKey, operation.bytes, now);
            } else if (operation.kind === "advance") now += operation.hours * HOUR;
            else {
                yield* index.collect(now, settings, 1_000);
                oracle.collect(now);
            }
            for (const key of KEYS)
                for (const secondaryKey of KEYS) {
                    const lookup = yield* index.lookup(
                        Uint8Array.of(key),
                        Uint8Array.of(secondaryKey),
                        now,
                        settings
                    );
                    assert.strictEqual(
                        describe(lookup),
                        oracle.lookup(key, secondaryKey, now),
                        `step ${step} (${operation.kind}), key ${key}, secondary key ${secondaryKey}`
                    );
                }
        }
    }).pipe(Effect.scoped);

it.effect.prop(
    "the index answers every lookup as the protocol's rules do",
    [Scenario],
    ([scenario]) => run(scenario),
    {
        arbitrary: { runs: 300, size: 40, seed: "sql-index-v1" },
        timeout: 120_000,
    }
);

it.effect("collection deletes retired objects only after the grace period", () =>
    Effect.gen(function* () {
        const index = yield* makeMemoryIndex;
        const publish = (id: string, now: number) =>
            index.publish(
                {
                    id,
                    key: Uint8Array.of(1),
                    secondaryKey: Uint8Array.of(1),
                    value: null,
                    valueObject: `values/${id}`,
                    blobId: id,
                    bytes: 1,
                },
                now,
                { ...settings, entriesPerKey: 1 }
            );
        yield* publish("a", 0);
        yield* publish("b", 1);
        assert.deepStrictEqual(
            (yield* index.collect(1 + settings.retiredGraceMs - 1, settings, 10)).objects,
            []
        );
        assert.deepStrictEqual((yield* index.collect(1 + settings.retiredGraceMs, settings, 10)).objects, [
            "values/a",
            "blobs/a",
        ]);
        assert.deepStrictEqual(yield* index.totals, { liveBytes: 1, liveEntries: 1 });
        assert.isTrue(yield* index.hasGenerations);
    }).pipe(Effect.scoped)
);
