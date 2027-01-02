/// <reference types="node" />
// From packages/workflows with workspace dependencies built, run
// vpx bench/selection.ts [items=10000] [concurrency=16] [mock latency ms=0] [trials=3]
// Storage experiment only. Real compiled private actions, SQLite WAL and
// JSON payloads. The sender is a deterministic local test double. No runtime
// privilege, network provider, query planning, or host lifecycle is simulated.
import { deepStrictEqual, equal, ok } from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import {
    inputPath,
    preparePrivateActions,
    schema as s,
    type PrivateMessage,
} from "@party-stack/ontology-spec";
import { actionDependenciesByName, actionWaves } from "@party-stack/ontology-storage/module";
import { compileWorkflow, program } from "../src/index.js";

const count = Number(process.argv[2] ?? 10_000);
const limit = Number(process.argv[3] ?? 16);
const latency = Number(process.argv[4] ?? 0);
const trials = Number(process.argv[5] ?? 3);
ok(Number.isSafeInteger(trials) && trials > 0);
ok(Number.isSafeInteger(count) && count >= 1);
ok(Number.isSafeInteger(latency) && latency >= 0);
const fields = { id: s.string(), source: s.string(), target: s.string(), text: s.string() };
const schema = s.ontology({
    objectTypes: { Transfer: s.objectType({ primaryKey: "id", properties: fields }) },
    actionTypes: { append: s.actionType({ parameters: fields }) },
});
const definition = program({
    ontology: schema,
    parameters: {},
    steps: ({ query, forEach, applyAction }) => {
        forEach(
            query.from({ r: "Transfer" }).select(({ r }) => ({
                id: r.id,
                source: r.source,
                target: r.target,
                text: r.text,
            })),
            (row) =>
                applyAction("append", {
                    id: row.id,
                    source: row.source,
                    target: row.target,
                    text: row.text,
                })
        );
    },
});
const handlers = compileWorkflow(schema, definition);
const capability = {
    name: "append",
    supportsIdempotency: true,
    access: {
        reads: [{ objectType: "Source", key: inputPath("source") }],
        writes: [{ objectType: "Target", key: inputPath("target") }],
    },
};
const resolve = actionDependenciesByName([capability]).get("append");
type Row = { id: string; source: string; target: string; text: string };
function transfers(hot: boolean): Row[] {
    return Array.from({ length: count }, (_, i) => ({
        id: "transfer-" + i,
        source: "shared",
        target: hot && i % 4 === 0 ? "popular" : "target-" + i,
        text: "line-" + i + "-" + "a".repeat(48),
    }));
}
type Mode = "inline" | "shared" | "fanout";
const round = (n: number) => Math.round(n * 100) / 100;

async function measure(mode: Mode, input: Row[]) {
    // Compare a cold reopen in both implementations. Freeze the plan once.
    const folder = mkdtempSync(join(tmpdir(), "selection-"));
    const file = join(folder, "work.sqlite");
    function open() {
        const db = new DatabaseSync(file);
        db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL");
        db.exec("CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY, value TEXT NOT NULL)");
        return {
            db,
            read: db.prepare("SELECT value FROM state WHERE id=?"),
            write: db.prepare("INSERT OR REPLACE INTO state(id,value) VALUES(?,?)"),
            remove: db.prepare("DELETE FROM state WHERE id=?"),
        };
    }
    let store = open();
    let prepared = preparePrivateActions(schema, handlers);
    const first = prepared.start({}).subscription!;
    const snapshot = prepared.actions.get(first.actionType)!;
    if (snapshot.request.kind !== "snapshot") throw new Error("Expected a frozen selection.");
    const rowsKey = snapshot.request.result!;
    const issue = (rows: Row[]) =>
        prepared.actions.get(first.actionType)!.onResult({ [rowsKey]: rows }).subscription!;
    let reads = 0,
        writes = 0,
        deletes = 0,
        commits = 0,
        payloadBytes = 0,
        inlineBytes = 0,
        rounds = 0,
        peak = 0,
        calls = 0;
    let restartMs = 0;
    const expected = new Map<string, string[]>();
    const received = new Map<string, string[]>();
    function record(map: Map<string, string[]>, row: Row) {
        const prior = map.get(row.target);
        const id = row.id + "=" + row.text;
        if (prior) prior.push(id);
        else map.set(row.target, [id]);
    }
    for (const row of input) record(expected, row);
    const get = (id: number) => {
        reads++;
        const row = store.read.get(id)!;
        return JSON.parse(String(row.value));
    };
    function put(id: number, value: unknown) {
        const encoded = JSON.stringify(value);
        const bytes = Buffer.byteLength(encoded);
        payloadBytes += bytes;
        writes++;
        store.write.run(id, encoded);
        return bytes;
    }
    function remove(id: number) {
        equal(Number(store.remove.run(id).changes), 1);
        deletes++;
    }
    function commit() {
        store.db.exec("COMMIT");
        commits++;
    }
    const reference = { selection: -1 };
    const refBytes = Buffer.byteLength(JSON.stringify(reference));
    let rows = input;
    let schedule: number[][] = [];
    let restarted = false;
    const began = performance.now();
    try {
        const startPlan = performance.now();
        // append forwards each selected row without renaming any properties.
        if (mode === "fanout")
            schedule = Array.from(actionWaves(rows.length, (i) => resolve?.(rows[i]!), limit));
        const planMs = performance.now() - startPlan;
        store.db.exec("BEGIN");
        const selectionBytes = mode === "inline" ? 0 : put(-1, rows);
        if (mode === "fanout") put(-2, schedule);
        const save = (index: number, message: PrivateMessage) => {
            const { actionType, parameters } = message;
            if (mode === "shared") {
                equal(parameters[rowsKey], rows);
                const bytes = put(index, { actionType, parameters: { ...parameters, [rowsKey]: reference } });
                // Exact reference-free checkpoint size, without issuing
                // quadratic writes. Cross-check against inline at small N.
                inlineBytes += bytes + selectionBytes - refBytes;
            } else put(index, message);
        };
        const dispatch = (wave: number) => {
            const indices = schedule[wave]!;
            // One child per item. Its primary key is the position in the
            // frozen selection. Build the actual invocation at delivery.
            for (const i of indices) put(i, { ...reference, wave });
        };
        if (mode === "fanout") dispatch(0);
        else save(0, issue(rows));
        commit();
        while (calls < count) {
            if (!restarted && calls >= Math.ceil(count / 2)) {
                const before = performance.now();
                store.db.close();
                store = open();
                prepared = preparePrivateActions(schema, handlers);
                if (mode !== "inline") rows = get(-1);
                // No in-memory program counter or surviving worker is
                // required to recover the pending group after a commit.
                const pending = store.db
                    .prepare("SELECT id FROM state WHERE id>=0 ORDER BY id")
                    .all()
                    .map((r) => Number(r.id));
                reads++;
                if (mode === "fanout") {
                    schedule = get(-2);
                    rounds = get(pending[0]!).wave;
                    deepStrictEqual(pending, schedule[rounds]);
                    calls = schedule.slice(0, rounds).reduce((n, batch) => n + batch.length, 0);
                } else {
                    equal(pending.length, 1);
                    rounds = calls = pending[0]!;
                }
                restartMs = performance.now() - before;
                restarted = true;
            }
            const current = mode === "fanout" ? schedule[rounds]! : [calls];
            peak = Math.max(peak, current.length);
            // Reverse completion order within each group. Per-key append
            // order must still match the sequential oracle. A real module
            // would use (run id, selection id, item index) as receipt key.
            const batch = [...current].reverse().map((index) => {
                const saved = get(index);
                if (mode === "fanout") {
                    equal(saved.wave, rounds);
                    equal(saved.selection, -1);
                }
                const message: PrivateMessage = mode === "fanout" ? issue([rows[index]!]) : saved;
                const { actionType, parameters } = message;
                if (mode === "shared") {
                    equal((parameters[rowsKey] as typeof reference).selection, -1);
                    parameters[rowsKey] = rows;
                }
                const action = prepared.actions.get(actionType)!;
                if (action.request.kind !== "applyAction") throw new Error("Unexpected request.");
                const row = action.request.parameters(parameters) as Row;
                return { index, row, reply: () => action.onResult(parameters).subscription };
            });
            // One fixed round trip per group of simultaneous sends.
            if (latency) await delay(latency);
            for (const { index, row, reply } of batch) {
                equal(row.id, input[index]!.id);
                record(received, row);
                calls++;
                const next = reply();
                store.db.exec("BEGIN");
                remove(index);
                if (mode === "fanout") {
                    equal(next, undefined);
                    if (calls === count) remove(-2);
                    else if (index === current[0]) dispatch(rounds + 1);
                } else if (next) save(index + 1, next);
                else equal(calls, count);
                if (calls === count && mode !== "inline") remove(-1);
                commit();
            }
            rounds++;
        }
        const ms = performance.now() - began;
        deepStrictEqual(received, expected);
        equal(store.db.prepare("SELECT COUNT(*) AS n FROM state").get()!.n, 0);
        return {
            mode,
            ms: round(ms),
            planMs: round(planMs),
            restartMs: round(restartMs),
            calls,
            rounds,
            peak,
            commits,
            reads,
            writes,
            deletes,
            payloadBytes,
            ...(mode === "shared" && { equivalentInlineBytes: inlineBytes }),
        };
    } finally {
        store.db.close();
        rmSync(folder, { recursive: true, force: true });
    }
}
for (const hot of [false, true]) {
    const input = transfers(hot);
    const shared: Awaited<ReturnType<typeof measure>>[] = [];
    const fanout: typeof shared = [];
    const inline: typeof shared = [];
    for (let trial = 0; trial < trials; trial++) {
        if (trial % 2 === 0) shared.push(await measure("shared", input));
        fanout.push(await measure("fanout", input));
        if (trial % 2 === 1) shared.push(await measure("shared", input));
        if (count <= 500) {
            const actual = await measure("inline", input);
            equal(shared[trial]!.equivalentInlineBytes, actual.payloadBytes);
            inline.push(actual);
        }
    }
    const medianTrial = (runs: typeof shared) => runs.sort((a, b) => a.ms - b.ms)[Math.floor(trials / 2)];
    console.log(
        JSON.stringify({
            count,
            limit,
            latency,
            trials,
            workload: hot ? "25% same target" : "disjoint targets",
            shared: medianTrial(shared),
            fanout: medianTrial(fanout),
            inline: medianTrial(inline),
        })
    );
}
