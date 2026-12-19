import { it } from "@effect/vitest";
import { ownedFixture } from "@party-stack/ontology-backend/testing";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Effect, Fiber, Schema, Stream } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";
import { makeRefreshChecks } from "../checks.js";
import { makeReplica } from "../testing.js";
import { ir } from "./oracle.js";
import type { ObjectChange } from "@party-stack/ontology-backend";
import type { TablesService } from "@party-stack/ontology-storage/tables";

const subset = { objectType: "Item" };
const put = (key: string, version: number): ObjectChange => ({
    ...subset,
    kind: "put",
    key,
    value: { id: key, group: "a", value: version, version },
});
const fixture = Effect.fnUntraced(function* (serial: boolean, tables?: TablesService) {
    const owned = yield* ownedFixture({
        namespace: "authority",
        ir,
        tables: yield* Memory.make(),
        mutators: { increment: () => Effect.void },
    });
    const options = {
        ir,
        startSync: false,
        execute: () => Effect.void,
        scheduling: serial ? ("serial" as const) : undefined,
    };
    let page: { cursor: string; changes: readonly ObjectChange[] } = { cursor: "0", changes: [] };
    const journal = yield* makeReplica({
        ...options,
        namespace: "journal",
        tables: tables ?? (yield* Memory.make()),
        backend: {
            ...owned,
            sourceId: "journal",
            subscribeSelection: undefined,
            changes: {
                pull: ({ cursor }) =>
                    Effect.succeed({
                        cursor: page.cursor,
                        hasMore: false,
                        commits: cursor === page.cursor ? [] : [page],
                    }),
            },
        },
    });
    const selected = yield* makeReplica({
        ...options,
        namespace: "selected",
        tables: yield* Memory.make(),
        backend: owned,
    });
    yield* selected.demand(subset);
    const opened = yield* selected.openParentDelivery();
    const pull = yield* Stream.toPull(opened.subscription.frames);
    const first = (yield* pull)[0]!;
    let sequence = first.sequence;
    yield* selected.receiveDelivery(first, opened.generation);
    const install = Effect.fnUntraced(function* (step: number, changes: readonly ObjectChange[]) {
        page = { cursor: String(step), changes };
        yield* journal.syncOnce;
        yield* selected.receiveDelivery(
            {
                ...first,
                kind: "patch",
                previous: sequence,
                sequence: ++sequence,
                metadata: {
                    ...first.metadata!,
                    revision: first.metadata!.revision + step,
                    cursor: page.cursor,
                },
                changes: changes.map((c) =>
                    c.kind === "put"
                        ? { kind: "put", record: { kind: "base", ...subset, key: c.key, value: c.value } }
                        : { kind: "remove", ref: { kind: "base", ...subset, key: c.key } }
                ),
            },
            opened.generation
        );
    });
    return { journal, selected, install };
});

const batches = Schema.Array(
    Schema.Array(
        Schema.Struct({
            id: Schema.Literals(["i0", "i1", "i2"]),
            remove: Schema.Boolean,
        })
    ).check(Schema.isMaxLength(14))
).check(Schema.isMinLength(2), Schema.isMaxLength(6));

// A whole selection and a journal must agree with the source after every prefix,
// including an empty commit, repeated keys and a delete followed by reinsertion.
it.live.prop(
    "journal and selected delivery advance together through ordered committed edits",
    [batches],
    ([edits]) =>
        Effect.scoped(
            Effect.gen(function* () {
                for (const serial of [true, false]) {
                    const { journal, selected, install } = yield* fixture(serial);
                    const source = new Map<string, number>();
                    let version = 0;
                    for (const [i, batch] of edits.entries()) {
                        const changes = batch.map(({ id, remove }): ObjectChange => {
                            if (remove) {
                                source.delete(id);
                                return { ...subset, kind: "delete", key: id };
                            }
                            source.set(id, ++version);
                            return put(id, version);
                        });
                        yield* install(i + 1, changes).pipe(Effect.timeout("2 seconds"));
                        for (const replica of [journal, selected]) {
                            const { rows, cursor } = yield* replica.snapshotSubset(subset);
                            expect(cursor).toBe(String(i + 1));
                            expect(new Map(rows.map(({ key, value }) => [key, value.version]))).toEqual(
                                source
                            );
                        }
                    }
                }
            })
        ),
    { arbitrary: { runs: 24, size: 16, seed: "committed-edits-v1" }, timeout: 60000 }
);

it.live("a failed journal page rolls back flushed rows and progress, then installs after reopening", () =>
    Effect.scoped(
        Effect.gen(function* () {
            const tables = yield* Memory.make();
            const rows = Array.from({ length: 129 }, (_, i) => put("row-" + i, 2));
            yield* Effect.scoped(
                Effect.gen(function* () {
                    const { journal, install } = yield* fixture(false, tables);
                    yield* install(1, [put("seed", 1)]);
                    const invalid = { ...put("bad", 2), key: "wrong" };
                    const result = yield* Effect.result(install(2, [...rows, invalid]));
                    expect(result).toMatchObject({ _tag: "Failure", failure: { kind: "InvalidResponse" } });
                    const after = yield* journal.snapshotSubset(subset);
                    expect(after.cursor).toBe("1");
                    expect(after.rows.map((r) => r.key)).toEqual(["seed"]);
                })
            );
            // InvalidResponse stops synchronization until the binding is reopened.
            const { journal, install } = yield* fixture(false, tables);
            yield* install(2, rows).pipe(Effect.timeout("2 seconds"));
            const repaired = yield* journal.snapshotSubset(subset);
            expect(repaired.cursor).toBe("2");
            expect(repaired.rows).toHaveLength(130);
        })
    )
);

it.effect("a scoped journal maintains its own type while another type still needs refresh", () =>
    Effect.gen(function* () {
        const definition = {
            ...ir,
            objectTypes: [...ir.objectTypes, { ...ir.objectTypes[0]!, name: "Other" }],
        };
        const owned = yield* ownedFixture({
            namespace: "scoped",
            ir: definition,
            tables: yield* Memory.make(),
            mutators: { increment: () => Effect.void },
        });
        let loads = 0;
        let version = 1;
        const replica = yield* makeReplica({
            namespace: "mixed",
            ir: definition,
            tables: yield* Memory.make(),
            startSync: false,
            execute: () => Effect.void,
            backend: {
                ...owned,
                subscribeSelection: undefined,
                changes: {
                    objectTypes: ["Item"],
                    pull: () => Effect.succeed({ cursor: "commit-A", commits: [], hasMore: false }),
                },
                loadSubset: (request) => {
                    const covered = request.from.source.objectType === "Item";
                    if (!covered) loads++;
                    return Effect.succeed({
                        complete: true,
                        cursor: covered ? "commit-A" : undefined,
                        rows: [{ key: "key", value: { id: "key", value: version, version, group: "a" } }],
                    });
                },
            },
        });
        const other = { objectType: "Other" };
        yield* replica.demand(subset);
        yield* replica.demand(other);
        yield* replica.syncOnce;
        const first = loads;
        expect(first).toBeGreaterThan(0);
        yield* replica.syncOnce;
        expect(loads).toBe(first);
        version++;
        yield* replica.markDemandedStale;
        yield* replica.syncOnce;
        expect((yield* replica.get("Other", "key"))?.version).toBe(2);
        expect((yield* replica.get("Item", "key"))?.version).toBe(1);
    })
);
it.effect("dataset checks share observations, skip unchanged polls and retain a hard refresh bound", () =>
    Effect.gen(function* () {
        let calls = 0;
        let token: string | undefined = "first";
        const checks = yield* makeRefreshChecks({
            shared: {
                objectTypes: ["Item", "Other"],
                intervalMs: 100,
                observe: Effect.sync(() => {
                    calls++;
                    return token;
                }),
            },
        });
        const count = [0, 0];
        const fibers = yield* Effect.forEach(["Item", "Other"], (type, i) =>
            Effect.forkChild(
                Stream.runForEach(checks(type, 200)!.stream, () =>
                    Effect.sync(() => {
                        count[i] = count[i]! + 1;
                    })
                )
            )
        );
        yield* TestClock.adjust(210);
        expect(calls).toBe(2);
        expect(count).toEqual([1, 1]);
        yield* TestClock.adjust(100);
        expect(count).toEqual([2, 2]);
        token = "second";
        yield* TestClock.adjust(100);
        expect(count).toEqual([3, 3]);
        token = undefined;
        yield* TestClock.adjust(100);
        expect(count).toEqual([4, 4]);
        yield* Effect.forEach(fibers, (fiber) => Fiber.interrupt(fiber));
        yield* TestClock.adjust(400);
        expect(calls).toBe(5);
    })
);
