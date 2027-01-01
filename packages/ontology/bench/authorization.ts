/// <reference types="node" />
// node packages/ontology/bench/authorization.ts [rows=100000] [iterations=5] [seed=42] [sqlite|memory] [changes|query]
// Compare the visible feed with an independent ownership model after each
// transfer. The two busiest projects receive 4% of all tasks between them.
// Keep the authorized view below the ordinary feed budget of 10,000 keys.
import { deepStrictEqual, ok } from "node:assert/strict";
import { queryData, readObjects } from "@party-stack/ontology-backend";
import { makeOwnedBackend } from "@party-stack/ontology-backend/owned";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { seedOntology } from "@party-stack/ontology-seed";
import { makeOntologyServer } from "@party-stack/ontology-server";
import { Type, type QueryDocument, type OntologyIR } from "@party-stack/ontology-spec";
import * as q from "@party-stack/ontology-spec/query/ir";
import { Runtime, Platform } from "@party-stack/runtime";
import { Effect } from "effect";
import { makePlatform, type StatementStats } from "./harness.ts";

const [count = 100_000, iterations = 5, seed = 42] = process.argv.slice(2, 5).map(Number);
const storage = process.argv[5] ?? "sqlite";
const mode = process.argv[6] ?? "changes";
ok(mode === "changes" || mode === "query");
ok(Number.isSafeInteger(count) && count >= 1_000 && count <= 100_000);
ok(Number.isSafeInteger(iterations) && iterations > 0 && iterations <= 100);
ok(storage === "sqlite" || storage === "memory");
const text = (name: string) => ({ name, displayName: name, type: Type.string({}) });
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
    context: { type: Type.struct({ fields: [text("viewer")] }) },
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
                            select: [
                                q.selectField("id", q.field("t", "id")),
                                // The app must be able to traverse this relation. For the
                                // feed, keep this foreign key private to test its mask.
                                ...(mode === "query"
                                    ? [q.selectField("project", q.field("t", "project"))]
                                    : []),
                            ],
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
    const runtime = yield* (yield* Platform).acquire({ owner: "bench", namespace: "authorized" });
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
    if (mode === "query") {
        // Compare the projected read with a hand-written owner filter and
        // an independently materialized result. Alternate execution order.
        const captures: Record<string, { ms: number; rows: number; statements: number }[]> = {};
        const document = (manual: boolean, top: boolean): QueryDocument => ({
            select: [
                q.sub("projects", {
                    from: { source: { objectType: "Project" }, binding: "board" },
                    where: manual ? q.eq(q.field("board", "owner"), q.literal("viewer")) : undefined,
                    orderBy: [{ expression: q.field("board", "id"), direction: "asc" }],
                    select: [
                        q.selectField("id", q.field("board", "id")),
                        q.sub("tasks", {
                            from: { source: { objectType: "Task" }, binding: "row" },
                            where: q.eq(q.field("row", "project"), q.field("board", "id")),
                            orderBy: [{ expression: q.field("row", "id"), direction: "asc" }],
                            page: top ? { limit: 5 } : undefined,
                            select: [q.selectField("id", q.field("row", "id"))],
                        }),
                    ],
                }),
            ],
        });
        const measure = Effect.fnUntraced(function* (
            name: string,
            build: (manual: boolean) => QueryDocument,
            expected: unknown,
            rows: number
        ) {
            for (let i = -1; i < iterations; i++)
                for (const manual of i % 2 ? [true, false] : [false, true]) {
                    const phase = name + (manual ? "Direct" : "Authorized");
                    const plan = build(manual);
                    stats.clear();
                    const start = performance.now();
                    const result = yield* queryData(manual ? owned : backend, plan);
                    const ms = performance.now() - start;
                    const statements = Array.from(stats.values()).reduce((sum, n) => sum + n.count, 0);
                    deepStrictEqual(structuredClone(result), expected);
                    if (i >= 0) (captures[phase] ??= []).push({ ms, rows, statements });
                }
        });
        for (const top of [true, false]) {
            const expected = [...allowed].sort().map((id) => ({
                id,
                tasks: [...byProject.get(id)!]
                    .sort()
                    .slice(0, top ? 5 : undefined)
                    .map((key) => ({ id: key })),
            }));
            const rows = expected.reduce((n, p) => n + p.tasks.length, 0);
            yield* measure(
                top ? "top" : "full",
                (manual) => document(manual, top),
                { projects: expected },
                rows
            );
        }
        // The application only requests tasks. The explicit baseline checks
        // the parent with EXISTS. A point read should visit one task and one
        // project, and a page should count only visible tasks.
        const visible = [...allowed].flatMap((id) => byProject.get(id)!).sort();
        for (const shape of ["page", "key", "forbidden"] as const) {
            const key =
                shape === "page" ? undefined : shape === "key" ? visible[0] : byProject.get(project(1))![0];
            if (shape !== "page") ok(key);
            const expected = key === undefined ? visible.slice(0, 50) : shape === "key" ? [key] : [];
            yield* measure(
                shape,
                (manual) => {
                    const access = q.exists({
                        from: { source: { objectType: "Project" }, binding: "p" },
                        where: q.and(
                            q.eq(q.field("p", "owner"), q.literal("viewer")),
                            q.eq(q.field("row", "project"), q.field("p", "id"))
                        ),
                        select: [],
                    });
                    const target = key !== undefined ? q.eq(q.field("row", "id"), q.literal(key)) : undefined;
                    return {
                        select: [
                            q.sub("tasks", {
                                from: { source: { objectType: "Task" }, binding: "row" },
                                where: manual ? (target ? q.and(target, access) : access) : target,
                                orderBy: [{ expression: q.field("row", "id"), direction: "asc" }],
                                page: { limit: 50 },
                                select: [q.selectField("id", q.field("row", "id"))],
                            }),
                        ],
                    };
                },
                { tasks: expected.map((id) => ({ id })) },
                expected.length
            );
        }
        return {
            node: process.version,
            storage,
            seed,
            count,
            iterations,
            parents: allowed.size,
            samples: captures,
        };
    }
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
    const result = yield* readObjects(backend, objectSubset("Task"));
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
