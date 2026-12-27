import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DuckDBInstance, type DuckDBConnection } from "@duckdb/node-api";
import { makeDuckDbBackend, type DuckDbExecutor } from "@party-stack/duckdb-ontology";
import { nodeExecutor } from "@party-stack/duckdb-ontology/node";
import { nodePlatform } from "@party-stack/node-runtime";
import { BackendError } from "@party-stack/ontology-backend";
import { makeHost } from "@party-stack/ontology-host";
import { schema as s } from "@party-stack/ontology-spec";
import { field, count, sub, selectField, eq, literal, sum } from "@party-stack/ontology-spec/query/ir";
import { module, compose, adapter, provide, build, owned } from "@party-stack/ontology/module";
import { Effect } from "effect";
import { expect, test } from "vite-plus/test";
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
    actionTypes: { record: s.actionType({ parameters: span }) },
});
const dashboard = s.ontology({
    id: "dashboard",
    objectTypes: { Project, Span },
    actionTypes: {
        create: s.actionType({ parameters: project }),
        record: s.actionType({ parameters: span }),
    },
});
const app = provide(compose({ ontology: dashboard, imports: { projects, telemetry } }), {
    projects: owned(module({ ontology: projects })),
    telemetry: adapter(telemetry, "events"),
});

// The binding owns the connection and its write semantics. This particular
// example has a single writer, rejects duplicate keys and promises no retries.
function events(executor: DuckDbExecutor) {
    return makeDuckDbBackend({
        ir: telemetry,
        executor,
        tables: { Span: { relation: "events.spans" } },
        action: (name) =>
            name !== "record"
                ? undefined
                : {
                      supportsIdempotency: false,
                      apply: ({ id, parameters: p }) =>
                          Effect.gen(function* () {
                              const [inserted] = yield* executor.execute({
                                  sql: "INSERT INTO events.spans SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM events.spans WHERE id = ?)",
                                  params: [p.id, p.project, p.duration, p.id],
                              });
                              if (Number(inserted?.Count) !== 1)
                                  return yield* new BackendError({
                                      operation: "record",
                                      kind: "InvalidRequest",
                                      retryable: false,
                                      message: "Duplicate span.",
                                  });
                              return {
                                  operationId: id,
                                  outcome: "committed" as const,
                                  affected: [{ objectType: "Span", keys: [String(p.id)] }],
                              };
                          }),
                  },
    });
}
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
        if (lake) {
            await conn.run("LOAD " + sqlString(lake));
            await conn.run(attach);
        } else await conn.run("ATTACH ':memory:' AS events");
        await conn.run("CREATE TABLE events.spans(id VARCHAR, project VARCHAR, duration INTEGER)");
        await conn.run(
            "INSERT INTO events.spans SELECT 's-' || i, IF(i % 2=0,'p1','p2'), 3 FROM range(25000) t(i)"
        );
        const statements: string[] = [];
        const sql = nodeExecutor(conn);
        const backend = events({
            execute: (statement) => {
                statements.push(statement.sql);
                return sql.execute(statement);
            },
        });
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const host = yield* makeHost({
                        adapters: { events: { version: "1", open: () => Effect.succeed(backend) } },
                    });
                    yield* host.deploy("demo", build(app));
                    const connection = yield* host.bind("demo", dashboard);
                    const { backend: session } = yield* connection.get({});
                    yield* session.applyAction({
                        name: "create",
                        id: "one",
                        parameters: { id: "p1", name: "Train station" },
                    });
                    const write = {
                        name: "record",
                        id: "two",
                        parameters: { id: "first", project: "p1", duration: 11 },
                    };
                    yield* session.applyAction(write);
                    expect(yield* Effect.isFailure(session.applyAction({ ...write, id: "duplicate" }))).toBe(
                        true
                    );

                    statements.length = 0;
                    const result = yield* session.query(summary, {
                        readLimits: { maxUnboundedRows: 16, maxOverfetchFactor: 2 },
                    });
                    expect(result).toEqual({
                        projects: [{ name: "Train station" }],
                        totals: [{ n: 12501, duration: 37511 }],
                    });
                    expect(statements).toHaveLength(1);
                    expect(statements[0]).toMatch(/count\s*\(/i);
                }).pipe(Effect.provide(platform))
            )
        );
        if (lake) await checkReopenedLake(conn, attach);
    } finally {
        conn.closeSync();
        db.closeSync();
        await rm(dir, { recursive: true, force: true });
    }
}, 20000);

async function checkReopenedLake(conn: DuckDBConnection, attach: string) {
    await conn.run("DETACH events");
    await conn.run(attach);
    const persisted = await conn.runAndReadAll("SELECT project,duration FROM events.spans WHERE id='first'");
    expect(persisted.getRowObjectsJS()).toEqual([{ project: "p1", duration: 11 }]);
    const snapshots = await conn.runAndReadAll("SELECT snapshot_id FROM events.snapshots()");
    expect(snapshots.getRowObjectsJS().length).toBeGreaterThanOrEqual(3);
}
