import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodePlatform } from "@party-stack/node-runtime";
import { makeOwnedBackend } from "@party-stack/ontology-backend/owned";
import { schema as s } from "@party-stack/ontology-spec";
import { eq, queryBuilder } from "@party-stack/ontology-spec/query";
import { subscribeToQuery } from "@party-stack/ontology-subscriptions";
import { MemoryRuntime, Platform, Runtime } from "@party-stack/runtime";
import { makeTestRuntime, memoryRuntimeFixture } from "@party-stack/runtime/testing";
import { Effect } from "effect";
import { testPostgres } from "../src/postgres.test-support.ts";

const driver = process.env.DRIVER ?? "sqlite";
const n = Number(process.env.ROWS ?? 10_000);
const snapshot = process.env.SNAPSHOT === "1";
assert(["memory", "sqlite", "postgres"].includes(driver));
assert(Number.isSafeInteger(n) && n >= 16);
if (driver === "postgres")
    assert(process.env.PARTY_STACK_TEST_POSTGRES_URL, "Provide a disposable test database");

const ir = s.ontology({
    id: "Deadlines",
    objectTypes: {
        Task: s.objectType({
            primaryKey: "id",
            properties: {
                id: s.string(),
                at: s.double(),
                ready: s.boolean(),
                label: s.string(),
            },
        }),
    },
});
const tasks = queryBuilder()
    .from({ t: "Task" })
    .where(({ t }) => eq(t.ready, true))
    .select(({ t }) => ({ id: t.id, at: t.at }));
const round = (n) => Number(n.toFixed(3));
const elapsed = (start) => round(performance.now() - start);
const bench = Effect.gen(function* () {
    const { tables } = yield* (yield* Platform).acquire({ owner: "benchmark", namespace: "activation" });
    // Control wake delivery so the measured turn includes the write, read,
    // dispatch and acknowledgement without a platform-specific timer delay.
    let armed = null;
    const runtime = yield* makeTestRuntime({
        ...memoryRuntimeFixture("benchmark", "activation"),
        tables: Effect.succeed(tables),
        alarm: () =>
            Effect.succeed({
                guarantee: "at-least-once",
                get: Effect.sync(() => armed),
                set: (at) =>
                    Effect.sync(() => {
                        armed = at;
                    }),
            }),
    });
    const owner = yield* makeOwnedBackend({ ir, history: { maxCommits: 0 } }).pipe(
        Effect.provideService(Runtime, runtime)
    );
    const start = Date.now() + 60_000_000;
    const task = (id, at) => ({ id: String(id), label: "Q".repeat(131), at, ready: true });
    const seed = performance.now();
    for (let base = 0; base < n; base += 2000) {
        const rows = Array.from({ length: Math.min(n - base, 2000) }, (_, k) =>
            task(base + k, start + base + k)
        );
        yield* owner.storage.transaction((tx) => tx.append("Task", rows));
    }
    const seedMs = elapsed(seed);
    const delivered = [];
    yield* subscribeToQuery(owner, {
        name: "bench",
        includeExisting: true,
        query: tasks,
        // Selecting from the entire result forces the snapshot path.
        rows: snapshot ? (read) => read : undefined,
        key: "id",
        revision: (row) => String(row.at),
        at: (row) => row.at,
        run: (row) => Effect.sync(() => delivered.push(row.id)),
    }).pipe(Effect.provideService(Runtime, runtime));
    yield* runtime.scheduler.start;
    const initial = performance.now();
    yield* runtime.scheduler.wake;
    const initialMs = elapsed(initial);
    assert.deepEqual(delivered, []);
    const updatesMs = [];
    const expected = [];
    for (let i = 0; i < 7; i++) {
        const id = Math.floor(n / 2) + i;
        const t = performance.now();
        yield* owner.storage.transaction((tx) => tx.put("Task", task(id, 1)));
        assert.equal(armed, 0);
        yield* runtime.scheduler.wake;
        updatesMs.push(elapsed(t));
        expected.push(String(id));
        assert.deepEqual(delivered, expected);
    }
    yield* runtime.scheduler.wake;
    assert.deepEqual(delivered, expected);
    return {
        driver,
        rows: n,
        snapshot,
        seedMs,
        initialMs,
        updatesMs,
        medianMs: updatesMs.toSorted((a, b) => a - b)[3],
        delivered: delivered.length,
    };
});
const dataDirectory = await mkdtemp(join(tmpdir(), "deadlines-"));
try {
    const platform =
        driver === "postgres"
            ? testPostgres(process.env.PARTY_STACK_TEST_POSTGRES_URL)
            : driver === "memory"
              ? Platform.layer(MemoryRuntime.layer)
              : nodePlatform({ dataDirectory });
    console.log(JSON.stringify(await Effect.runPromise(Effect.scoped(bench.pipe(Effect.provide(platform))))));
} finally {
    await rm(dataDirectory, { recursive: true, force: true });
}
