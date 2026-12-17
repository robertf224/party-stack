import { Schema } from "effect";
import { expect, test } from "vite-plus/test";
import { OntologyDescriptionCodec } from "./description.js";
import { BackendError } from "./errors.js";
import { defaultReadLimits, readBudget, resolveReadLimits } from "./readLimits.js";

test("a read's budget is its window times the factor, capped by maxUnboundedRows unless it asks for more", () => {
    const limits = (maxOverfetchFactor: number, maxUnboundedRows: number) => ({
        maxOverfetchFactor,
        maxUnboundedRows,
    });
    expect(readBudget(defaultReadLimits, 5)).toBe(10_000);
    expect(readBudget(defaultReadLimits, 25_000)).toBe(25_000);
    expect(readBudget(defaultReadLimits, Infinity)).toBe(10_000);
    expect(readBudget(limits(1.2, Infinity), 5)).toBe(6);
    // 100 * 1.15 is 114.99999999999999 in binary.
    expect(readBudget(limits(1.15, Infinity), 100)).toBe(115);
    expect(readBudget(limits(1.2, Infinity), Infinity)).toBe(Infinity);
    expect(readBudget(limits(4, 8), 5)).toBe(8);
    expect(readBudget(limits(4, 8), 10)).toBe(10);
    expect(readBudget(limits(1, 0), 5)).toBe(5);
    expect(readBudget(limits(1, 0), Infinity)).toBe(0);
    expect(readBudget(limits(Infinity, Infinity), 5)).toBe(Infinity);
    expect(readBudget(limits(Infinity, Infinity), 0)).toBe(0);
});

test("each limit given wins, else the inherited one, else the default", () => {
    expect(resolveReadLimits(undefined)).toEqual(defaultReadLimits);
    expect(resolveReadLimits({ maxOverfetchFactor: 2 }, { maxUnboundedRows: 50 })).toEqual({
        maxOverfetchFactor: 2,
        maxUnboundedRows: 50,
    });
    expect(
        resolveReadLimits(
            { maxOverfetchFactor: undefined, maxUnboundedRows: Infinity },
            { maxOverfetchFactor: 1, maxUnboundedRows: 50 }
        )
    ).toEqual({ maxOverfetchFactor: 1, maxUnboundedRows: Infinity });
});

test.each([
    { maxOverfetchFactor: 0.99 },
    { maxOverfetchFactor: Number.NaN },
    { maxOverfetchFactor: -Infinity },
    { maxOverfetchFactor: "2" as unknown as number },
    { maxUnboundedRows: -1 },
    { maxUnboundedRows: 2.5 },
    { maxUnboundedRows: Number.NaN },
    { maxUnboundedRows: Number.MAX_SAFE_INTEGER + 1 },
])("rejects %o", (given) => {
    const resolved = resolveReadLimits(given);
    expect(resolved).toBeInstanceOf(BackendError);
    expect(resolved).toMatchObject({ kind: "InvalidConfiguration", retryable: false });
});

test.each([
    ["its own encoding", OntologyDescriptionCodec],
    ["its JSON codec", Schema.toCodecJson(OntologyDescriptionCodec)],
])("a description carries read limits through JSON by %s, Infinity included", (_, codec) => {
    for (const readLimits of [
        { maxOverfetchFactor: Infinity, maxUnboundedRows: 10_000 },
        { maxOverfetchFactor: 1.2, maxUnboundedRows: Infinity },
        { maxOverfetchFactor: 1, maxUnboundedRows: 0 },
    ]) {
        const description = {
            version: 2 as const,
            replication: "committed" as const,
            sourceId: "source",
            supportsIdempotency: true,
            readLimits,
        };
        const wire = JSON.stringify(Schema.encodeSync(codec)(description));
        expect(Schema.decodeUnknownSync(codec)(JSON.parse(wire))).toEqual(description);
    }
    expect(
        JSON.parse(
            JSON.stringify(
                Schema.encodeSync(codec)({
                    version: 2,
                    replication: "committed",
                    sourceId: "source",
                    supportsIdempotency: true,
                    readLimits: { maxOverfetchFactor: Infinity, maxUnboundedRows: Infinity },
                })
            )
        ).readLimits
    ).toEqual({ maxOverfetchFactor: null, maxUnboundedRows: null });
    for (const readLimits of [
        { maxOverfetchFactor: 0.5, maxUnboundedRows: 1 },
        { maxOverfetchFactor: 1, maxUnboundedRows: -1 },
        { maxOverfetchFactor: 1, maxUnboundedRows: 1.5 },
    ])
        expect(() =>
            Schema.decodeUnknownSync(codec)({
                version: 2,
                replication: "committed",
                sourceId: "source",
                supportsIdempotency: true,
                readLimits,
            })
        ).toThrow("readLimits");
});
