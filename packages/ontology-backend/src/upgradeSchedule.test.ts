import { it } from "@effect/vitest";
import { make as memory } from "@party-stack/ontology-storage/memory/tables";
import { readModuleState, readPendingUpgrade } from "@party-stack/ontology-storage/module";
import { Table } from "@party-stack/ontology-storage/tables";
import { notesUpgradeFixture } from "@party-stack/ontology-storage/testing";
import {
    MemoryBlobBytesStore,
    Runtime,
    RuntimePartition,
    RuntimeError,
    type MakeAlarm,
} from "@party-stack/runtime";
import { Clock, Effect } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";
import { prepareOwnedUpgrade } from "./owned.js";
import { ownedFixture } from "./testing.js";

const { v1, contentAndPins } = notesUpgradeFixture;
const namespace = "deploy";
const request = {
    namespace,
    operationId: "migration",
    expected: { revision: "1", generation: 1 },
    module: contentAndPins,
};
const fixture = Effect.gen(function* () {
    const tables = yield* memory();
    const source = yield* ownedFixture({ namespace, tables, module: v1 });
    yield* source.storage.transaction((tx) =>
        tx.append(
            "Note",
            ["a", "b", "c", "d"].map((id) => ({ id, body: id }))
        )
    );
    const slot = Table.make<number>({ name: "native-slot" });
    const at = tables.get(slot, "deadline");
    const fail = (cause: unknown) => new RuntimeError({ operation: "alarm.set", cause });
    let reject = false;
    const alarm: MakeAlarm = () =>
        Effect.succeed({
            guarantee: "at-least-once",
            get: at.pipe(
                Effect.map((d) => d ?? null),
                Effect.mapError(fail)
            ),
            set: (d) =>
                Effect.gen(function* () {
                    if (d === null) return yield* tables.delete(slot, "deadline").pipe(Effect.mapError(fail));
                    yield* tables.put(slot, "deadline", d).pipe(Effect.mapError(fail));
                    if (reject) {
                        reject = false;
                        return yield* fail("unavailable");
                    }
                }),
        });
    const boot = Runtime.make({ tables, alarm, blobBytes: new MemoryBlobBytesStore() }).pipe(
        Effect.provideService(RuntimePartition, { owner: "test", namespace })
    );
    const open = Effect.fnUntraced(function* (desired: "prepared" | "active" | "cancelled" = "prepared") {
        const runtime = yield* boot;
        const job = yield* prepareOwnedUpgrade({
            ...request,
            schedule: { desired, intervalMs: 10, limit: 2 },
        }).pipe(Effect.provideService(Runtime, runtime));
        yield* runtime.scheduler.start;
        return { job, wake: runtime.scheduler.wake };
    });
    return {
        tables,
        source,
        open,
        boot,
        at,
        rejectNext: () => {
            reject = true;
        },
    };
});

it.effect("a cold owner resumes bounded work, parks at ready and waits for a reviewed activation", () =>
    Effect.gen(function* () {
        const { tables, source, open, at } = yield* fixture;
        const initial = yield* Clock.currentTimeMillis;
        yield* Effect.scoped(
            Effect.gen(function* () {
                const { job, wake } = yield* open();
                expect(yield* at).toBe(initial + 10);
                yield* wake;
                expect((yield* job.status).copiedRows).toBe(0);
                yield* TestClock.adjust(10);
                yield* wake;
                yield* wake;
                expect(yield* job.status).toMatchObject({
                    phase: "copying",
                    copiedRows: 2,
                    updatedAt: initial + 10,
                });
            })
        );
        expect(yield* at).toBe(initial + 20);
        yield* TestClock.adjust(100);
        yield* source.storage.transaction((tx) => tx.put("Note", { id: "a", body: "during" }));
        yield* Effect.scoped(
            Effect.gen(function* () {
                const { job, wake } = yield* open();
                expect(yield* at).toBe(initial + 20);
                yield* wake;
                expect(yield* job.status).toMatchObject({ phase: "catchingUp", copiedRows: 4 });
                yield* TestClock.adjust(10);
                yield* wake;
                expect((yield* job.status).phase).toBe("ready");
                expect(yield* at).toBeUndefined();
                yield* TestClock.adjust(100);
                yield* wake;
                expect((yield* readModuleState(tables, namespace))!.revision).toBe("1");
            })
        );
        yield* source.storage.transaction((tx) => tx.delete("Note", "c"));
        const { job, wake } = yield* open("active");
        yield* wake;
        const active = yield* job.status;
        expect(active.phase).toBe("active");
        expect(yield* at).toBeUndefined();
        expect(yield* readPendingUpgrade(tables, namespace)).toBeUndefined();
        const current = yield* ownedFixture({
            namespace,
            tables,
            module: contentAndPins,
            expected: active.to,
        });
        expect(yield* current.storage.read((tx) => tx.get("Note", "a"))).toMatchObject({ content: "during" });
        expect(yield* current.storage.read((tx) => tx.get("Note", "c"))).toBeUndefined();
    })
);

it.effect("a failed first alarm rolls back the reservation and releases the source for a retry", () =>
    Effect.gen(function* () {
        const { tables, boot, rejectNext, at } = yield* fixture;
        const runtime = yield* boot;
        yield* runtime.scheduler.start;
        const prepare = (limit: number) =>
            prepareOwnedUpgrade({ ...request, schedule: { limit } }).pipe(
                Effect.provideService(Runtime, runtime)
            );
        expect(yield* Effect.isFailure(prepare(0))).toBe(true);
        expect(yield* readPendingUpgrade(tables, namespace)).toBeUndefined();
        rejectNext();
        expect(yield* Effect.isFailure(prepare(2))).toBe(true);
        expect(yield* readPendingUpgrade(tables, namespace)).toBeUndefined();
        expect(yield* at).toBeUndefined();
        const job = yield* prepare(2);
        expect(yield* at).toBe((yield* Clock.currentTimeMillis) + 1000);
        yield* TestClock.adjust(1000);
        rejectNext();
        yield* runtime.scheduler.wake;
        expect((yield* job.status).copiedRows).toBe(0);
        yield* TestClock.adjust(1000);
        yield* runtime.scheduler.wake;
        expect((yield* job.status).copiedRows).toBe(2);
    })
);

it.effect("cancelling an orphan after eviction releases the reservation without publishing", () =>
    Effect.gen(function* () {
        const { tables, open, at } = yield* fixture;
        yield* Effect.scoped(
            Effect.gen(function* () {
                const { wake } = yield* open();
                yield* TestClock.adjust(10);
                yield* wake;
            })
        );
        const reservation = yield* readPendingUpgrade(tables, namespace);
        expect(reservation?.operationId).toBe(request.operationId);
        const { job, wake } = yield* open("cancelled");
        for (let n = 0; n < 5 && (yield* at) !== undefined; n++) {
            yield* TestClock.adjust(10);
            yield* wake;
        }
        expect((yield* job.status).phase).toBe("cancelled");
        expect(yield* at).toBeUndefined();
        expect(yield* readPendingUpgrade(tables, namespace)).toBeUndefined();
        expect((yield* readModuleState(tables, namespace))!.revision).toBe("1");
    })
);
