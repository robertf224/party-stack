import * as PgliteClient from "@effect/sql-pglite/PgliteClient";
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { classifyBackendFailure } from "@party-stack/ontology-backend";
import { policyView } from "@party-stack/ontology-backend/policy";
import { boundedReader, executeQuery } from "@party-stack/ontology-backend/query";
import { ownedFixture } from "@party-stack/ontology-backend/testing";
import {
    inputPath,
    implementation as makeImplementation,
    Type,
    type OntologyIR,
    type QueryDocument,
    type TypeDef,
} from "@party-stack/ontology-spec";
import * as q from "@party-stack/ontology-spec/query/ir";
import { compiledModel } from "@party-stack/ontology-storage/driver";
import { Table, field } from "@party-stack/ontology-storage/tables";
import { Effect, Schema, Arbitrary, Layer } from "effect";
import { expect, test } from "vitest";
import { make } from "./tables.js";
import type { QueryReader } from "@party-stack/ontology-backend/query";
import type { SqlClient } from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

/** An in-memory database of `dialect`. */
const dialectLayer = (dialect: string): Layer.Layer<SqlClient, SqlError> =>
    dialect === "sqlite" ? SqliteClient.layer({ filename: ":memory:" }) : PgliteClient.layer();

const property = (name: string, type: TypeDef = Type.string({})) => ({ name, displayName: name, type });
const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    actionTypes: [],
    functions: [],
    context: { type: Type.struct({ fields: [property("allowed", Type.boolean({}))] }) },
    objectTypes: [
        {
            name: "Project",
            displayName: "Project",
            pluralDisplayName: "Projects",
            primaryKey: "id",
            properties: [property("id"), property("allowed", Type.boolean({}))],
        },
        {
            name: "Issue",
            displayName: "Issue",
            pluralDisplayName: "Issues",
            primaryKey: "id",
            properties: [
                property("id"),
                property("projectId"),
                property("title"),
                property("rank", Type.optional({ type: Type.integer({}) })),
                property("visible", Type.boolean({})),
            ],
        },
    ],
};
interface Issue {
    id: string;
    projectId: string;
    title: string;
    rank: number | undefined;
    visible: boolean;
}
const parents = Table.make<Record<string, unknown>>({ name: "ranked-projects" });
const children = Table.make<Record<string, unknown>>({ name: "ranked-issues" });
const selections = ["id", "projectId", "title", "rank"].map((name) =>
    q.selectField(name, q.field("i", name))
);
const childQuery = (limit: number, offset: number, descending: boolean, nulls: "first" | "last") => ({
    from: { source: { objectType: "Issue" }, binding: "i" },
    where: q.and(
        q.eq(q.field("i", "projectId"), q.field("p", "id")),
        q.eq(q.field("i", "visible"), q.literal(true))
    ),
    orderBy: [
        {
            expression: q.field("i", "rank"),
            direction: descending ? ("desc" as const) : ("asc" as const),
            nulls,
        },
    ],
    page: { limit, offset },
    select: selections,
});
const document = (child: ReturnType<typeof childQuery>): QueryDocument => ({
    select: [
        q.sub("projects", {
            from: { source: { objectType: "Project" }, binding: "p" },
            select: [q.selectField("id", q.field("p", "id")), q.sub("issues", child)],
        }),
    ],
});
const select = ({ id, projectId, title, rank }: Issue) => ({ id, projectId, title, rank });

test.each(["sqlite", "pg"] as const)(
    "%s ranked queries match reference/domain and authorization oracles",
    async (dialect) => {
        const program = Effect.gen(function* () {
            const tables = yield* make();
            for (const name of ["id", "allowed"])
                yield* tables.ensureIndex(parents, { name, field: field(name) });
            for (const name of ["id", "projectId", "rank", "visible"])
                yield* tables.ensureIndex(children, { name, field: field(name) });
            const sources = { Project: parents, Issue: children };
            let nativeRows = 0;
            let nativeCalls = 0;
            let declined = 0;
            const run = (doc: QueryDocument, definition = ir, reference = false, authorized = false) =>
                tables.read((tx) =>
                    Effect.gen(function* () {
                        const boundary = <A>(effect: Effect.Effect<A, unknown>) =>
                            effect.pipe(
                                Effect.mapError((cause) => classifyBackendFailure("query.test", cause))
                            );
                        const reader: QueryReader = {
                            ir: definition,
                            loadSubset: (name, query) =>
                                boundary(tx.query(sources[name as keyof typeof sources], query)),
                            ...(!reference
                                ? ({
                                      loadGroupedSubset: (name, partition, query) =>
                                          boundary(
                                              tx.queryGrouped!(
                                                  sources[name as keyof typeof sources],
                                                  partition,
                                                  query
                                              )
                                          ).pipe(
                                              Effect.tap((rows) =>
                                                  Effect.sync(() => {
                                                      if (rows === undefined) declined++;
                                                      else {
                                                          nativeCalls++;
                                                          nativeRows += rows.length;
                                                      }
                                                  })
                                              )
                                          ),
                                  } satisfies Pick<QueryReader, "loadGroupedSubset">)
                                : {}),
                        };
                        const view = authorized ? yield* policyView(reader, { allowed: true }) : undefined;
                        return yield* executeQuery(doc, {
                            reader: view?.reader ?? reader,
                            canReadProperty: view?.canReadProperty,
                            context: { allowed: true },
                            strategy: reference ? "reference" : "planned",
                        });
                    })
                );
            const replace = (data: Issue[], allowed: readonly boolean[] = [true, true, true]) =>
                tables.transaction((tx) =>
                    Effect.gen(function* () {
                        yield* tx.clear(parents);
                        yield* tx.clear(children);
                        for (const [i, value] of allowed.entries())
                            yield* tx.put(parents, `p${i}`, { id: `p${i}`, allowed: value });
                        for (const row of data) yield* tx.put(children, row.id, { ...row });
                    })
                );

            const sample: Issue[] = Array.from({ length: 30 }, (_, i) => ({
                id: `i${String(i).padStart(2, "0")}`,
                projectId: `p${i % 3}`,
                title: "matchA",
                rank: i % 5,
                visible: i % 4 !== 0,
            }));
            yield* replace(sample);
            const child = childQuery(2, 1, true, "last");
            const actual = yield* run(document(child));
            expect(actual.value).toEqual((yield* run(document(child), ir, true)).value);
            expect(nativeCalls).toBe(1);
            expect(nativeRows).toBe(6);

            // Title has no native projection here. Ranking before its residual predicate
            // would let a nonmatching high-ranked row displace a matching row.
            const residual = {
                ...childQuery(1, 0, true, "last"),
                where: q.and(child.where, q.like(q.field("i", "title"), q.literal("match_"))),
            };
            yield* replace([
                ...sample,
                { id: "bad", projectId: "p0", title: "matchLong", rank: 100, visible: true },
            ]);
            expect((yield* run(document(residual))).value).toEqual(
                (yield* run(document(residual), ir, true)).value
            );
            expect(declined).toBeGreaterThan(0);
            yield* tables.ensureIndex(children, { name: "title", field: field("title") });
            const beforeLike = nativeCalls;
            expect((yield* run(document(residual))).value).toEqual(
                (yield* run(document(residual), ir, true)).value
            );
            expect(nativeCalls).toBe(beforeLike + 1);

            const propertyResult = yield* Arbitrary.checkEffect(
                Arbitrary.all([
                    Arbitrary.schema(
                        Schema.Array(
                            Schema.Struct({
                                group: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 })),
                                rank: Schema.UndefinedOr(
                                    Schema.Int.check(Schema.isBetween({ minimum: -3, maximum: 3 }))
                                ),
                                visible: Schema.Boolean,
                            })
                        ).check(Schema.isMaxLength(45))
                    ),
                    Arbitrary.schema(
                        Schema.Array(Schema.Boolean).check(Schema.isMinLength(3), Schema.isMaxLength(3))
                    ),
                    Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 }))),
                    Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 }))),
                    Arbitrary.schema(Schema.Boolean),
                    Arbitrary.schema(Schema.Boolean),
                ]),
                ([rows, allowed, limit, offset, descending, nullsFirst]) =>
                    Effect.gen(function* () {
                        const data: Issue[] = rows.map((row, i) => ({
                            id: `i${String(i).padStart(2, "0")}`,
                            projectId: `p${row.group}`,
                            rank: row.rank,
                            visible: row.visible,
                            title: "matchA",
                        }));
                        yield* replace(data, allowed);
                        const nulls = nullsFirst ? "first" : "last";
                        const child = childQuery(limit, offset, descending, nulls);
                        const compare = (a: Issue, b: Issue) => {
                            let result = 0;
                            if (a.rank === undefined || b.rank === undefined)
                                result =
                                    a.rank === b.rank
                                        ? 0
                                        : (a.rank === undefined ? -1 : 1) * (nullsFirst ? 1 : -1);
                            else result = (a.rank - b.rank) * (descending ? -1 : 1);
                            return result || a.id.localeCompare(b.id);
                        };
                        const expected = allowed.map((_, i) => ({
                            id: `p${i}`,
                            issues: data
                                .filter((row) => row.projectId === `p${i}` && row.visible)
                                .sort(compare)
                                .slice(offset, offset + limit)
                                .map(select),
                        }));
                        const query = document(child);
                        expect((yield* run(query)).value).toEqual({ projects: expected });
                        expect((yield* run(query, ir, true)).value).toEqual({
                            projects: expected,
                        });
                        const definition: OntologyIR = {
                            ...ir,
                            policy: {
                                objects: {
                                    select: [
                                        q.sub("projects", {
                                            from: { source: { objectType: "Project" }, binding: "p" },
                                            where: q.eq(q.field("p", "allowed"), q.context("allowed")),
                                            select: [
                                                q.selectField("id", q.field("p", "id")),
                                                q.sub("issues", child),
                                            ],
                                        }),
                                    ],
                                },
                            },
                        };
                        const caller: QueryDocument = {
                            select: [
                                q.sub("issues", {
                                    from: { source: { objectType: "Issue" }, binding: "i" },
                                    select: selections,
                                }),
                            ],
                        };
                        const visible = expected
                            .flatMap((row, i) => (allowed[i] ? row.issues : []))
                            .sort((a, b) => a.id.localeCompare(b.id));
                        expect((yield* run(caller, definition, false, true)).value).toEqual({
                            issues: visible,
                        });
                        expect((yield* run(caller, definition, true, true)).value).toEqual({
                            issues: visible,
                        });
                    }).pipe(Effect.as(true), Effect.catchDefect(Effect.fail)),
                { runs: 35 }
            );
            expect(Arbitrary.formatCheckFailure(propertyResult)).toBeUndefined();

            const escaped = yield* tables.read((tx) =>
                Effect.succeed(tx.queryGrouped!(children, field("projectId"), { limit: 1 }))
            );
            expect(yield* Effect.result(escaped)).toMatchObject({
                _tag: "Failure",
                failure: { reason: { kind: "Closed" } },
            });
        });
        await Effect.runPromise(Effect.scoped(program).pipe(Effect.provide(dialectLayer(dialect))));
    },
    60000
);

test.each(["sqlite", "pg"] as const)(
    "%s semijoins apply all filters before paging and never multiply roots",
    async (dialect) => {
        const program = Effect.gen(function* () {
            const tables = yield* make();
            const module = makeImplementation({
                revision: "1",
                ontology: ir,
                indexes: [
                    { name: "rank", kind: "ordered", objectType: "Issue", expressions: [inputPath("rank")] },
                    {
                        name: "visible",
                        kind: "ordered",
                        objectType: "Issue",
                        expressions: [inputPath("visible")],
                    },
                    {
                        name: "allowed",
                        kind: "ordered",
                        objectType: "Project",
                        expressions: [inputPath("allowed")],
                    },
                ],
            });
            const owner = yield* ownedFixture({ namespace: "semijoin", tables, module });
            const model = owner.installation!.model;
            const issuesTable = compiledModel(model).stores.get(model.objects.Issue!)!.table;
            const lazy = { name: 'query:scalar:["projectId"]', field: field("projectId") };
            yield* tables.ensureIndex(issuesTable, lazy, { automatic: true });
            const usage = tables
                .indexes(issuesTable)
                .pipe(Effect.map((all) => all.find((i) => i.name === lazy.name)!.usage!));
            const ids = ["p0", "p1", "p2", "p3", "p4", "p\0last"];
            yield* owner.storage.transaction((tx) =>
                Effect.gen(function* () {
                    yield* tx.append(
                        "Project",
                        ids.map((id, i) => ({ id, allowed: i !== 0 }))
                    );
                    yield* tx.append(
                        "Issue",
                        ids.flatMap((projectId, i) =>
                            Array.from({ length: i + 1 }, (_, j) => ({
                                id: projectId + ":" + j,
                                projectId,
                                visible: i !== 2,
                                title: "match",
                                rank: j,
                            }))
                        )
                    );
                })
            );
            const projects = { source: { objectType: "Project" }, binding: "p" };
            const issues = { source: { objectType: "Issue" }, binding: "i" };
            const build = (inverse: boolean, page?: { limit: number; offset: number }): QueryDocument => {
                const root = inverse ? projects : issues,
                    inner = inverse ? issues : projects;
                const allowed = q.eq(q.field("p", "allowed"), q.literal(true));
                const visible = q.eq(q.field("i", "visible"), q.literal(true));
                const match = q.eq(q.field("i", "projectId"), q.field("p", "id"));
                return {
                    select: [
                        q.sub("items", {
                            from: root,
                            where: q.and(
                                inverse ? allowed : visible,
                                q.exists({
                                    from: inner,
                                    where: q.and(match, inverse ? visible : allowed),
                                    select: [],
                                })
                            ),
                            orderBy: [{ expression: q.field(root.binding, "id"), direction: "desc" }],
                            ...(page && { page }),
                            select: [q.selectField("id", q.field(root.binding, "id"))],
                        }),
                    ],
                };
            };
            let scans = 0,
                joins = 0;
            const run = (doc: QueryDocument, reference = false, bounded = false) =>
                owner.storage.read((tx) =>
                    Effect.gen(function* () {
                        const reader: QueryReader = {
                            ir,
                            loadSubset: (name, scan, select) => {
                                scans++;
                                return tx.loadSubset(name, scan, select);
                            },
                            semijoin: (...args) =>
                                tx.semijoin!(...args).pipe(
                                    Effect.tap((rows) =>
                                        Effect.sync(() => {
                                            if (rows !== undefined) joins++;
                                        })
                                    )
                                ),
                        };
                        return (yield* executeQuery(doc, {
                            reader: bounded
                                ? boundedReader(reader, { maxUnboundedRows: 1, maxOverfetchFactor: 2 })
                                : reader,
                            strategy: reference ? "reference" : "planned",
                        })).value;
                    })
                );
            for (const inverse of [true, false])
                for (const page of [undefined, { limit: 2, offset: 1 }, { limit: 1, offset: 40 }]) {
                    const doc = build(inverse, page);
                    const oracle = yield* run(doc, true);
                    scans = joins = 0;
                    const before = yield* usage;
                    expect(yield* run(doc)).toEqual(oracle);
                    expect((yield* usage).reads).toBe(before.reads + 1);
                    expect({ scans, joins }).toEqual({ scans: 0, joins: 1 });
                    expect(yield* owner.query(doc)).toEqual(oracle);
                    if (page) expect(yield* run(doc, false, true)).toEqual(oracle);
                    else expect((yield* Effect.flip(run(doc, false, true))).kind).toEqual("NotImplemented");
                }
        });
        await Effect.runPromise(Effect.scoped(program).pipe(Effect.provide(dialectLayer(dialect))));
    },
    30000
);
