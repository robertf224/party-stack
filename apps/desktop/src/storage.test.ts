import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { makeDuckDbTables } from "@party-stack/duckdb-ontology/node";
import { nodePlatform } from "@party-stack/node-runtime";
import { queryData } from "@party-stack/ontology-backend";
import { makeHost } from "@party-stack/ontology-host";
import { inputPath, schema as s } from "@party-stack/ontology-spec";
import { field, count, sub, selectField, eq, literal, sum } from "@party-stack/ontology-spec/query/ir";
import { compiledModel, digestBytesSync } from "@party-stack/ontology-storage/driver";
import { installModule, buildModule, readModuleState } from "@party-stack/ontology-storage/module";
import { implementOntology, compose, isolated, provide, build, owned } from "@party-stack/ontology/module";
import { MemoryBlobBytesStore, Platform, Runtime, RuntimePartition } from "@party-stack/runtime";
import { Effect, Layer } from "effect";
import { expect, test, vi } from "vite-plus/test";
import { testPostgres } from "./postgres.test-support";

const project = { id: s.string(), name: s.string() };
const span = { id: s.string(), project: s.string(), duration: s.integer() };
const Project = s.objectType({ primaryKey: "id", properties: project });
const Span = s.objectType({ primaryKey: "id", properties: span });
const projects = s.ontology({
    id: "projects",
    objectTypes: { Project },
    actionTypes: ({ createObject }) => ({
        create: s.actionType({ parameters: project, program: (args) => [createObject("Project", args)] }),
    }),
});
const telemetry = s.ontology({
    id: "telemetry",
    objectTypes: { Span },
    actionTypes: ({ createObject }) => ({
        record: s.actionType({ parameters: span, program: (args) => [createObject("Span", args)] }),
    }),
});
const telemetryModule = implementOntology(telemetry, {
    indexes: [
        { name: "byProject", kind: "ordered", objectType: "Span", expressions: [inputPath("project")] },
    ],
});
const dashboard = compose({ id: "dashboard", imports: { projects, telemetry } });
const app = provide(dashboard, {
    projects: owned(implementOntology(projects)),
    telemetry: owned(telemetryModule, { storage: isolated("analytics"), history: { maxCommits: 0 } }),
});

const summary = {
    select: [
        sub("projects", {
            from: { source: { objectType: "Project" }, binding: "p" },
            select: [selectField("name", field("p", "name"))],
        }),
        sub("totals", {
            from: { source: { objectType: "Span" }, binding: "s" },
            where: eq(field("s", "project"), literal("p1")),
            groupBy: { binding: "g", keys: [] },
            select: [selectField("n", count()), selectField("duration", sum(field("s", "duration")))],
        }),
    ],
};

const sqlString = (s: string) => "'" + s.replaceAll("'", "''") + "'";
// No extension installation or network access in CI. Supply a local signed
// DuckLake extension to run the exact same checks against a Parquet lake.
test("one client queries projects and records and groups spans in a different store", async () => {
    const dir = await mkdtemp(join(tmpdir(), "daybreak-storage-"));
    const db = await DuckDBInstance.create(":memory:", { autoinstall_known_extensions: "false" });
    const conn = await db.connect();
    try {
        const lake = process.env.DAYBREAK_DUCKLAKE;
        const postgres = process.env.PARTY_STACK_TEST_POSTGRES_URL;
        const platform = postgres ? testPostgres(postgres) : nodePlatform({ dataDirectory: dir });
        const attach =
            "ATTACH " +
            sqlString("ducklake:" + join(dir, "catalog.db")) +
            " AS events (DATA_PATH " +
            sqlString(join(dir, "data")) +
            ")";
        const mount = lake ? attach : "ATTACH " + sqlString(join(dir, "events.db")) + " AS events";
        if (lake) await conn.run("LOAD " + sqlString(lake));
        await conn.run(mount);
        const queries = vi.spyOn(conn, "runAndReadAll");
        const analytics = Platform.layer(
            Layer.effect(
                Runtime,
                Effect.gen(function* () {
                    const { namespace, owner } = yield* RuntimePartition;
                    const prefix =
                        "events_" +
                        digestBytesSync(new TextEncoder().encode(JSON.stringify([owner, namespace]))).slice(
                            0,
                            32
                        );
                    const tables = yield* makeDuckDbTables({ connection: conn, database: "events", prefix });
                    // Bootstrap a synthetic history before the first serving scope.
                    if (!(yield* readModuleState(tables, namespace))) {
                        const { model } = yield* installModule({
                            namespace,
                            tables,
                            module: buildModule(telemetryModule).manifest,
                        });
                        const rows = compiledModel(model).stores.get(model.objects.Span!)!.table;
                        yield* tables.putMany(
                            rows,
                            Array.from({ length: 25000 }, (_, i) => {
                                const id = "s-" + i;
                                return {
                                    key: id,
                                    value: { id, project: i % 2 === 0 ? "p1" : "p2", duration: 3 },
                                };
                            })
                        );
                    }
                    return yield* Runtime.make({ tables, blobBytes: new MemoryBlobBytesStore() });
                })
            )
        );
        const graph = build(app);
        const run = (first: boolean) =>
            Effect.scoped(
                Effect.gen(function* () {
                    const host = yield* makeHost();
                    if (first) {
                        const plan = yield* host.plan("demo", graph);
                        expect(plan.nodes.find((n) => n.ontology === "telemetry")?.storage).toEqual(
                            isolated("analytics")
                        );
                        yield* host.deploy(plan);
                    }
                    const connection = yield* host.bind("demo", dashboard.ontology);
                    const { backend: session } = yield* connection.get({});
                    const write = {
                        name: "record",
                        id: "two",
                        parameters: { id: "first", project: "p1", duration: 11 },
                    };
                    if (first) {
                        yield* session.applyAction({
                            name: "create",
                            id: "one",
                            parameters: { id: "p1", name: "Train station" },
                        });
                        yield* session.applyAction(write);
                        expect(
                            yield* Effect.isFailure(session.applyAction({ ...write, id: "duplicate" }))
                        ).toBe(true);
                    }
                    // Replay a committed id both immediately and after a process restart.
                    yield* session.applyAction(write);
                    queries.mockClear();
                    const result = yield* queryData(session, summary, {
                        readLimits: { maxUnboundedRows: 16, maxOverfetchFactor: 2 },
                    });
                    expect(result).toEqual({
                        projects: [{ name: "Train station" }],
                        totals: [{ n: 12501, duration: 37511 }],
                    });
                    const statements = queries.mock.calls.map(([q]) => q);
                    const [statement, params] = queries.mock.calls.find(([q]) => /sum\s*\(/i.test(q))!;
                    const plan = yield* Effect.promise(async () =>
                        (
                            await conn.runAndReadAll("EXPLAIN (ANALYZE, FORMAT JSON) " + statement, params)
                        ).getRowObjectsJS()
                    );
                    const profile = String(plan[0]!.explain_value);
                    expect(profile).toContain("UNGROUPED_AGGREGATE");
                    expect(profile).toMatch(/"Filters".*p1/);
                    if (lake) {
                        const files = Number(profile.match(/"Total Files Read":\s*"(\d+)"/)?.[1]);
                        expect(files).toBeGreaterThan(0);
                        expect(files).toBeLessThanOrEqual(3);
                    }
                    expect(statements.filter((q) => /sum\s*\(/i.test(q))).toHaveLength(1);
                    expect(statements.some((q) => /SELECT row_key,data FROM .*_object_/i.test(q))).toBe(
                        false
                    );
                })
            );
        await Effect.runPromise(
            Effect.gen(function* () {
                yield* run(true);
                yield* Effect.promise(async () => {
                    await conn.run("DETACH events");
                    await conn.run(mount);
                });
                yield* run(false);
            }).pipe(Effect.provide(platform.pipe(Platform.withStorage("analytics", analytics))))
        );
        if (lake) {
            const snapshots = await conn.runAndReadAll("SELECT snapshot_id FROM events.snapshots()");
            expect(snapshots.getRowObjectsJS().length).toBeGreaterThanOrEqual(3);
        }
    } finally {
        conn.closeSync();
        db.closeSync();
        await rm(dir, { recursive: true, force: true });
    }
}, 90000);
