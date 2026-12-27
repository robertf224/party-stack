import { automate, ownedQuery } from "@party-stack/ontology-automations";
import { makeOwnedBackend, prepareOwnedUpgrade } from "@party-stack/ontology-backend/owned";
import { schema as s } from "@party-stack/ontology-spec";
import { lte, now, queryBuilder } from "@party-stack/ontology-spec/query";
import { castScalar } from "@party-stack/ontology-spec/query/ir";
import { readModuleState } from "@party-stack/ontology-storage/module";
import { notesUpgradeFixture } from "@party-stack/ontology-storage/testing";
import { Runtime } from "@party-stack/runtime";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Clock, Effect } from "effect";
import { expect, it } from "vite-plus/test";
import { makeDurableObjectRuntime } from "../src/index.js";
import { makeNativeAlarm, NativeAlarm } from "../src/nativeAlarm.js";
import type { RuntimeAlarmTest } from "./worker.js";

interface TestEnvironment {
    RUNTIME_ALARM: DurableObjectNamespace<RuntimeAlarmTest>;
}
const alarmClock = (now: number) => ({
    currentTimeMillis: Effect.succeed(now),
    currentTimeMillisUnsafe: () => now,
    currentTimeNanos: Effect.succeed(BigInt(now) * 1_000_000n),
    currentTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
    monotonicTimeNanos: Effect.succeed(0n),
    monotonicTimeNanosUnsafe: () => 0n,
    sleep: () => Effect.die("Unexpected timer in native alarm test"),
});
const namespace = (env as unknown as TestEnvironment).RUNTIME_ALARM;

it("commits, replaces, rolls back and cancels the native slot with the Tables write", async () => {
    const stub = namespace.get(namespace.newUniqueId());
    const at = Date.now() + 60_000;
    expect(await stub.edit(at)).toMatchObject({ result: "Success", at, alarm: at });
    expect(await stub.edit(at - 1000, true)).toMatchObject({
        result: "Failure",
        staged: at - 1000,
        at,
        alarm: at,
    });
    expect(await stub.edit(null, true)).toMatchObject({ result: "Failure", staged: null, at, alarm: at });
    expect(await stub.edit(at + 1000)).toMatchObject({ at: at + 1000, alarm: at + 1000 });
    expect(await stub.edit(null)).toMatchObject({ result: "Success", at: null, alarm: null });
    expect(await runDurableObjectAlarm(stub)).toBe(false);
});

it("awaits a due pass from a platform event and rearms the next deadline", async () => {
    const stub = namespace.get(namespace.newUniqueId());
    const before = Date.now();
    expect(await stub.edit(before)).toMatchObject({ result: "Success", at: before, runs: 0 });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const next = await stub.state();
    expect(next.runs).toBe(1);
    expect(next.at).toBeGreaterThanOrEqual(before + 60_000);
    expect(next.alarm).toBe(next.at);
});

it("leaves an unchanged native slot alone and rejects a different object's transaction", async () => {
    const storage = {};
    const writes: (number | null)[] = [];
    let at: number | null = null;
    const txn = {
        getAlarm: async () => at,
        setAlarm: async (value: number) => {
            writes.push(value);
            at = value;
        },
        deleteAlarm: async () => {
            writes.push(null);
            at = null;
        },
    };
    await Effect.runPromise(
        Effect.gen(function* () {
            const alarm = makeNativeAlarm(storage);
            const foreign = yield* Effect.result(
                alarm.set(1).pipe(Effect.provideService(NativeAlarm, { storage: {}, txn }))
            );
            expect(foreign._tag).toBe("Failure");
            for (const bad of [-1, NaN, 0.3, Infinity]) {
                expect(
                    (yield* Effect.result(
                        alarm.set(bad).pipe(Effect.provideService(NativeAlarm, { storage, txn }))
                    ))._tag
                ).toBe("Failure");
            }
            for (const deadline of [null, 0, 0, 1, 100, 100, 200, null, null]) {
                yield* alarm.set(deadline).pipe(Effect.provideService(NativeAlarm, { storage, txn }));
            }
            expect(writes).toEqual([1, 100, 200, null]);
        })
    );
});

it("resumes an owned schema copy on the same Durable Object alarm across cold mounts", async () => {
    const stub = namespace.get(namespace.newUniqueId());
    const { v1, contentAndPins } = notesUpgradeFixture;
    const start = Date.now() + 60_000;
    const mount = (now: number, seed = false) =>
        runInDurableObject(stub, async (_instance, state) => {
            const runtimeId = "notes";
            const status = await Effect.runPromise(
                Effect.scoped(
                    Effect.gen(function* () {
                        const runtime = yield* makeDurableObjectRuntime({
                            storage: state.storage,
                            owner: state.id.toString(),
                            namespace: runtimeId,
                        });
                        if (seed)
                            yield* Effect.scoped(
                                Effect.gen(function* () {
                                    const source = yield* makeOwnedBackend({ module: v1 }).pipe(
                                        Effect.provideService(Runtime, runtime)
                                    );
                                    yield* source.storage.transaction((tx) =>
                                        tx.append("Note", [
                                            { id: "a", body: "first" },
                                            { id: "b", body: "second" },
                                        ])
                                    );
                                })
                            );
                        const job = yield* prepareOwnedUpgrade({
                            operationId: "second-release",
                            expected: { revision: "1", generation: 1 },
                            module: contentAndPins,
                            schedule: { desired: "active", limit: 1, intervalMs: 1000 },
                        }).pipe(Effect.provideService(Runtime, runtime));
                        yield* runtime.scheduler.start;
                        if (!seed) yield* runtime.scheduler.wake;
                        const revision = (yield* readModuleState(runtime.tables, runtimeId))?.revision;
                        return { progress: yield* job.status, revision };
                    })
                ).pipe(Effect.provideService(Clock.Clock, alarmClock(now)))
            );
            return { ...status, alarm: await state.storage.getAlarm() };
        });
    expect(await mount(start, true)).toMatchObject({
        revision: "1",
        alarm: start + 1000,
        progress: { copiedRows: 0 },
    });
    expect(await mount(start + 1000)).toMatchObject({
        revision: "1",
        alarm: start + 2000,
        progress: { copiedRows: 1 },
    });
    expect(await mount(start + 2000)).toMatchObject({
        revision: "1",
        alarm: start + 3000,
        progress: { copiedRows: 2 },
    });
    expect(await mount(start + 3000)).toMatchObject({
        revision: "2",
        alarm: null,
        progress: { phase: "active" },
    });
    expect(await runDurableObjectAlarm(stub)).toBe(false);
});

it.each(["timer", "query"])(
    "checkpoints a %s deadline and a lost reply on the native alarm across cold mounts",
    async (kind) => {
        const stub = namespace.get(namespace.newUniqueId());
        const start = Date.now() + 120_000;
        const ir = s.ontology({
            id: "reminders",
            objectTypes: {
                Task: s.objectType({ primaryKey: "id", properties: { id: s.string(), due: s.timestamp() } }),
                Reminder: s.objectType({ primaryKey: "id", properties: { id: s.string() } }),
            },
            actionTypes: ({ createObject }) => ({
                remind: s.actionType({
                    parameters: { id: s.string() },
                    program: (args) => [createObject("Reminder", args)],
                }),
            }),
        });
        const tasks = queryBuilder<typeof ir.Type>().from({ task: "Task" });
        const selected = kind === "query" ? tasks.where(({ task }) => lte(task.due, now())) : tasks;
        const mount = (now: number, seed = false) =>
            runInDurableObject(stub, async (_instance, state) => {
                const result = await Effect.runPromise(
                    Effect.scoped(
                        Effect.gen(function* () {
                            const runtime = yield* makeDurableObjectRuntime({
                                storage: state.storage,
                                owner: state.id.toString(),
                                namespace: "tasks",
                            });
                            const backend = yield* makeOwnedBackend({ ir, history: { maxCommits: 0 } }).pipe(
                                Effect.provideService(Runtime, runtime)
                            );
                            const reminders = yield* automate({
                                name: "reminders",
                                query: ownedQuery(backend, selected),
                                key: "id",
                                at: kind === "query" ? undefined : (task) => task.due.epochMilliseconds,
                                run: (task, occurrence) =>
                                    Effect.gen(function* () {
                                        yield* backend.applyAction({
                                            id: occurrence.id,
                                            name: "remind",
                                            parameters: { id: task.id },
                                        });
                                        if (occurrence.attempt === 1) return yield* Effect.fail("reply lost");
                                    }),
                            }).pipe(Effect.provideService(Runtime, runtime));
                            yield* runtime.scheduler.start;
                            if (seed)
                                yield* backend.storage.transaction((tx) =>
                                    tx.put("Task", {
                                        id: "one",
                                        due: castScalar(new Date(start + 2000).toISOString(), "timestamp"),
                                    })
                                );
                            yield* runtime.scheduler.wake;
                            return {
                                progress: yield* reminders.state("one"),
                                reminder: yield* backend.storage.read((tx) => tx.get("Reminder", "one")),
                            };
                        })
                    ).pipe(Effect.provideService(Clock.Clock, alarmClock(now)))
                );
                return { ...result, alarm: await state.storage.getAlarm() };
            });
        const initial = await mount(start, true);
        expect(initial.alarm).toBe(start + 2000);
        if (kind === "query") expect(initial.progress).toBeUndefined();
        else expect(initial.progress).toMatchObject({ status: "pending", attempt: 0 });
        expect(initial.reminder).toBeUndefined();
        const first = await mount(start + 2000);
        const id = initial.progress?.id ?? first.progress!.id;
        expect(first).toMatchObject({
            progress: { id, status: "retrying", attempt: 1 },
            reminder: { id: "one" },
            alarm: start + 3000,
        });
        expect(await mount(start + 2999)).toMatchObject({
            progress: { id, status: "retrying", attempt: 1 },
            alarm: start + 3000,
        });
        for (const now of [start + 3000, start + 4000]) {
            expect(await mount(now)).toMatchObject({
                progress: { id, status: "completed", attempt: 2 },
                reminder: { id: "one" },
            });
        }
    }
);
