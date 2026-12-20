/// <reference types="node" />
// node packages/ontology/bench/authorizedChanges.ts [rows=100000] [iterations=5] [seed=42] [sqlite|memory]
// Compare the visible feed with an independent ownership model after each
// transfer. The two busiest projects receive 4% of all tasks between them.
// Keep the authorized view below the ordinary feed budget of 10,000 keys.
import { deepStrictEqual, ok } from "node:assert/strict";
import { makeOwnedBackend } from "@party-stack/ontology-backend/owned";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { seedOntology } from "@party-stack/ontology-seed";
import { makeOntologyServer } from "@party-stack/ontology-server";
import { o, type OntologyIR } from "@party-stack/ontology-spec";
import * as q from "@party-stack/ontology-spec/query/ir";
import { Runtime, Runtimes } from "@party-stack/runtime";
import { Effect } from "effect";
import { makePlatform, type StatementStats } from "./harness.ts";

const [count = 100_000, iterations = 5, seed = 42] = process.argv.slice(2, 5).map(Number);
const storage = process.argv[5] ?? "sqlite";
ok(Number.isSafeInteger(count) && count >= 1_000 && count <= 100_000);
ok(Number.isSafeInteger(iterations) && iterations > 0 && iterations <= 100);
ok(storage === "sqlite" || storage === "memory");
const text = (name: string) => ({ name, displayName: name, type: o.string({}) });
const object = (name: string, field: string) => ({
    name,
    displayName: name,
    pluralDisplayName: name + "s",
    primaryKey: "id",
    properties: [text("id"), text(field)],
});
const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    actionTypes: [],
    functions: [],
    context: { type: o.struct({ fields: [text("viewer")] }), partition: [["viewer"]] },
    objectTypes: [object("Project", "owner"), object("Task", "project")],
    policy: {
        objects: {
            select: [
                q.sub("projects", {
                    from: { source: { objectType: "Project" }, binding: "p" },
                    where: q.eq(q.field("p", "owner"), q.context("viewer")),
                    select: [
                        q.selectField("id", q.field("p", "id")),
                        q.sub("tasks", {
                            from: { source: { objectType: "Task" }, binding: "t" },
                            where: q.eq(q.field("t", "project"), q.field("p", "id")),
                            select: [q.selectField("id", q.field("t", "id"))],
                        }),
                    ],
                }),
            ],
        },
    },
};
const data = seedOntology(ir, {
    version: 1,
    seed,
    objects: {
        Project: { count: 1000 },
        Task: {
            count,
            properties: {
                project: { kind: "reference", target: "Project", hot: { count: 2, probability: 0.04 } },
            },
        },
    },
});
const project = (i: number) => String(data.key("Project", i));
const allowed = new Set(Array.from({ length: 25 }, (_, i) => project(i + 2)).concat(project(0)));
const byProject = new Map<string, string[]>();
const samples: Record<string, { ms: number; changes: number; statements: number }[]> = {};
const stats: StatementStats = new Map();
const platform = makePlatform(storage, stats);
const run = Effect.gen(function* () {
    const runtime = yield* (yield* Runtimes).acquire({ owner: "bench", namespace: "authorized" });
    const owned = yield* makeOwnedBackend({ ir }).pipe(Effect.provideService(Runtime, runtime));
    yield* owned.storage.transaction((tx) =>
        Effect.gen(function* () {
            for (const row of data.rows("Project")) {
                const id = String(row.id);
                byProject.set(id, []);
                yield* tx.put("Project", { id, owner: allowed.has(id) ? "viewer" : "other" });
            }
        })
    );
    for (let i = 0; i < count; i += 500)
        yield* owned.storage.transaction((tx) =>
            Effect.gen(function* () {
                for (const row of data.rows("Task", i, Math.min(i + 500, count))) {
                    byProject.get(String(row.project))!.push(String(row.id));
                    yield* tx.put("Task", row);
                }
            })
        );
    const bound = yield* makeOntologyServer({
        kind: "owned",
        backend: owned,
        ir,
        context: { viewer: "viewer" },
        enableRealtime: true,
    }).pipe(Effect.flatMap((server) => server.bind("")));
    const backend = bound.options.backend!;
    const feed = backend.changes!;
    const resident = new Set<string>();
    const projects = new Set<string>();
    let cursor: string | undefined;
    const verify = Effect.fnUntraced(function* (phase: string) {
        stats.clear();
        const start = performance.now();
        const page = yield* feed.pull({ cursor });
        const ms = performance.now() - start;
        const statements = Array.from(stats.values()).reduce((sum, n) => sum + n.count, 0);
        ok(!page.hasMore);
        cursor = page.cursor;
        const expected = new Set([...allowed].flatMap((id) => byProject.get(id)!));
        let changes = 0;
        for (const commit of page.commits)
            for (const change of commit.changes) {
                const id = String(change.key);
                const target = change.objectType === "Project" ? projects : resident;
                if (change.kind === "put") {
                    deepStrictEqual(change.value, { id });
                    ok(!target.has(id));
                    target.add(id);
                } else ok(target.delete(id));
                changes++;
            }
        deepStrictEqual(resident, expected);
        deepStrictEqual(projects, allowed);
        (samples[phase] ??= []).push({ ms, changes, statements });
    });
    const edit = Effect.fnUntraced(function* (index: number, owner: string, phase: string) {
        const id = project(index);
        yield* owned.storage.transaction((tx) => tx.put("Project", { id, owner }));
        if (owner === "viewer") allowed.add(id);
        else allowed.delete(id);
        yield* verify(phase);
    });
    yield* verify("initial");
    for (let i = 0; i < iterations; i++) {
        yield* verify("idle");
        yield* edit(51, "viewer", "grant");
        yield* edit(51, "other", "revoke");
        yield* edit(52, i % 2 ? "other" : "hidden", "invisible");
        yield* edit(1, "viewer", "grantHot");
        yield* edit(1, "other", "revokeHot");
    }
    const result = yield* backend.query(objectSubset("Task"));
    deepStrictEqual(new Set(result.rows.map((row) => String(row.key))), resident);
    return { node: process.version, storage, seed, count, iterations, resident: resident.size, samples };
});
try {
    console.log(
        JSON.stringify(await Effect.runPromise(Effect.scoped(run).pipe(Effect.provide(platform.layer))))
    );
} finally {
    platform.cleanup();
}
