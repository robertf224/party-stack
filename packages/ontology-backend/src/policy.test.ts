import { it } from "@effect/vitest";
import { Type, Expression } from "@party-stack/ontology-spec";
import {
    contains,
    user as currentUser,
    context,
    eq,
    exists,
    field,
    literal,
    selectCase,
    selectField,
    sub,
} from "@party-stack/ontology-spec/query/ir";
import {
    and,
    eq as scanEq,
    field as scanField,
    evaluateQuery,
    or,
    lt,
    not,
} from "@party-stack/ontology-storage";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { Table } from "@party-stack/ontology-storage/tables";
import { Runtime } from "@party-stack/runtime";
import { makeTestRuntime, memoryRuntimeFixture } from "@party-stack/runtime/testing";
import { Effect, Schema, Stream } from "effect";
import { describe, expect } from "vitest";
import { makeOwnedBackend, type OwnedStorageTransaction } from "./owned.js";
import { policyProperties } from "./policy.js";
import { projectionCheckpoints } from "./policy/changes.js";
import { policyIndexes } from "./policy/indexes.js";
import { grantImpact, grantKeyLimit } from "./policy/planner.js";
import { evaluatePolicyView } from "./policy/view.js";
import { objectDocument } from "./query.js";
import { objectSubset } from "./subset.js";
import type { QueryReader } from "./query.js";
import type { OntologyIR, Query as QueryIR, QuerySelection, TypeDef } from "@party-stack/ontology-spec";
import type { Key, Query as Scan } from "@party-stack/ontology-storage";

const property = (name: string, type: TypeDef = Type.string({})) => ({ name, displayName: name, type });
const definition = (): OntologyIR => ({
    types: [],
    linkTypes: [],
    actionTypes: [],
    functions: [],
    user: Type.string({}),
    objectTypes: [
        {
            name: "Project",
            displayName: "Project",
            pluralDisplayName: "Projects",
            primaryKey: "id",
            properties: [property("id"), property("admins", Type.list({ elementType: Type.string({}) }))],
        },
        {
            name: "Issue",
            displayName: "Issue",
            pluralDisplayName: "Issues",
            primaryKey: "id",
            properties: [
                property("id"),
                property("title"),
                property("projectId"),
                property("rank", Type.integer({})),
                property("secret"),
            ],
        },
    ],
});
const fields = (binding: string): QuerySelection[] => [
    ...["id", "title", "projectId", "rank"].map((p) => selectField(p, field(binding, p))),
    selectCase({
        branches: [
            {
                condition: eq(currentUser(), literal("admin")),
                select: [selectField("secret", field(binding, "secret"))],
            },
        ],
    }),
];
function reader(ir: OntologyIR, data: Record<string, Record<string, unknown>[]>) {
    const calls: { objectType: string; query?: Scan; returned: number }[] = [];
    const source: QueryReader = {
        ir,
        loadSubset: (objectType, query) => {
            const rows = evaluateQuery(
                (data[objectType] ?? []).map((value) => ({ key: value.id as string, value })),
                query ?? {}
            );
            calls.push({ objectType, query, returned: rows.length });
            return Effect.succeed(rows);
        },
    };
    return { source, calls };
}

function projectGrants() {
    const ir = definition();
    ir.policy = {
        objects: {
            select: [
                sub("projects", {
                    from: { source: { objectType: "Project" }, binding: "p" },
                    where: contains(field("p", "admins"), currentUser()),
                    select: [
                        selectField("id", field("p", "id")),
                        sub("issues", {
                            from: { source: { objectType: "Issue" }, binding: "i" },
                            where: eq(field("i", "projectId"), field("p", "id")),
                            select: [
                                selectField("id", field("i", "id")),
                                selectField("title", field("i", "title")),
                            ],
                        }),
                    ],
                }),
            ],
        },
    };
    return ir;
}

const strategies = ["rewrite", "eager"] as const;

describe("authorization planning", () => {
    it("collects grants across repeated types and selections referring to ancestor bindings", async () => {
        const ir = definition();
        ir.policy = {
            objects: {
                select: [
                    sub("first", {
                        from: { source: { objectType: "Issue" }, binding: "a" },
                        where: eq(field("a", "id"), literal("a")),
                        select: [
                            sub("second", {
                                from: { source: { objectType: "Issue" }, binding: "b" },
                                where: eq(field("b", "id"), literal("b")),
                                select: [
                                    selectField("title", field("b", "title")),
                                    selectField("secret", field("a", "secret")),
                                ],
                            }),
                        ],
                    }),
                ],
            },
        };
        const properties = policyProperties(ir);
        expect(properties.allowed.get("Issue")).toEqual(new Set(["id", "title", "secret"]));
        expect(properties.guaranteed.get("Issue")).toEqual(new Set(["id"]));
        for (const strategy of strategies) {
            const { source } = reader(ir, {
                Issue: [
                    { id: "a", title: "A", secret: "a-secret" },
                    { id: "b", title: "B", secret: "b-secret" },
                ],
            });
            const view = evaluatePolicyView(source, { user: "user" }, undefined, strategy);
            expect(await Effect.runPromise(view.tx.loadSubset("Issue"))).toEqual([
                { key: "a", value: { id: "a", secret: "a-secret" } },
                { key: "b", value: { id: "b", title: "B" } },
            ]);
        }
    });
    it("prepares bounded indexes for policy predicates/correlations rather than selected output fields", () => {
        const ir = definition();
        ir.policy = {
            objects: {
                select: [
                    sub("projects", {
                        from: { source: { objectType: "Project" }, binding: "p" },
                        where: contains(field("p", "admins"), currentUser()),
                        select: [
                            sub("issues", {
                                from: { source: { objectType: "Issue" }, binding: "i" },
                                where: eq(field("i", "projectId"), field("p", "id")),
                                select: fields("i"),
                            }),
                        ],
                    }),
                ],
            },
        };
        const indexes = policyIndexes(ir);
        expect(indexes).toEqual(
            expect.arrayContaining([
                {
                    objectType: "Project",
                    index: expect.objectContaining({
                        field: { _tag: "Field", path: ["admins"] },
                        multiEntry: true,
                    }),
                },
                {
                    objectType: "Issue",
                    index: expect.objectContaining({ field: { _tag: "Field", path: ["projectId"] } }),
                },
            ])
        );
        expect(indexes.some((entry) => entry.index.field.path[0] === "secret")).toBe(false);
        expect(indexes.some((entry) => entry.index.field.path[0] === "title")).toBe(false);
    });
    it.live.prop(
        "both strategies agree with a domain oracle over hierarchical grants, windows and cell guards",
        [
            Schema.Array(
                Schema.Struct({
                    project: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 })),
                    rank: Schema.Int.check(Schema.isBetween({ minimum: -5, maximum: 5 })),
                })
            ).check(Schema.isMaxLength(24)),
            Schema.Struct({
                admin: Schema.Boolean,
                policyLimit: Schema.UndefinedOr(
                    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 }))
                ),
                policyOffset: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 })),
                filter: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 })),
                selected: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 24 })),
                desc: Schema.Boolean,
                limit: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8 })),
                offset: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 })),
                extraGrant: Schema.Boolean,
                after: Schema.Boolean,
            }),
        ],
        ([generated, options]) =>
            Effect.gen(function* () {
                const ir = definition();
                const user = options.admin ? "admin" : "user";
                const projects = [
                    { id: "p0", admins: ["user", "admin"] },
                    { id: "p1", admins: ["admin"] },
                    { id: "p2", admins: [] },
                ];
                const issues = generated.map((r, i) => ({
                    id: `i${String(i).padStart(2, "0")}`,
                    title: `Issue ${i}`,
                    projectId: `p${r.project}`,
                    rank: r.rank,
                    secret: "private",
                }));
                ir.policy = {
                    objects: {
                        select: [
                            sub("projects", {
                                from: { source: { objectType: "Project" }, binding: "p" },
                                where: contains(field("p", "admins"), currentUser()),
                                select: [
                                    selectField("id", field("p", "id")),
                                    sub("issues", {
                                        from: { source: { objectType: "Issue" }, binding: "i" },
                                        where: eq(field("i", "projectId"), field("p", "id")),
                                        orderBy: [{ expression: field("i", "rank"), direction: "desc" }],
                                        page:
                                            options.policyLimit === undefined && options.policyOffset === 0
                                                ? undefined
                                                : {
                                                      limit: options.policyLimit,
                                                      offset: options.policyOffset,
                                                  },
                                        select: fields("i"),
                                    }),
                                ],
                            }),
                            ...(options.extraGrant
                                ? [
                                      sub("extra", {
                                          from: { source: { objectType: "Issue" }, binding: "extra" },
                                          where: eq(field("extra", "rank"), literal(0)),
                                          select: fields("extra"),
                                      }),
                                  ]
                                : []),
                        ],
                    },
                };
                const id = `i${String(options.selected).padStart(2, "0")}`;
                const where =
                    options.filter === 0
                        ? undefined
                        : options.filter === 1
                          ? scanEq(scanField("id"), id)
                          : options.filter === 2
                            ? or(scanEq(scanField("id"), id), lt(scanField("rank"), 0))
                            : and(not(scanEq(scanField("projectId"), "p2")), lt(scanField("rank"), 2));
                const matches = (i: (typeof issues)[number]) =>
                    options.filter === 0 ||
                    (options.filter === 1
                        ? i.id === id
                        : options.filter === 2
                          ? i.id === id || i.rank < 0
                          : i.projectId !== "p2" && i.rank < 2);
                const query: Scan = {
                    where,
                    orderBy: [{ field: scanField("rank"), direction: options.desc ? "desc" : "asc" }],
                    limit: options.limit,
                    ...(options.after ? { after: { values: [0], key: id } } : { offset: options.offset }),
                };
                const grants = new Map<string, (typeof issues)[number]>();
                for (const project of projects.filter((p) => p.admins.includes(user))) {
                    const selected = issues
                        .filter((i) => i.projectId === project.id)
                        .sort((a, b) => b.rank - a.rank || a.id.localeCompare(b.id))
                        .slice(
                            options.policyOffset,
                            options.policyLimit === undefined
                                ? undefined
                                : options.policyOffset + options.policyLimit
                        );
                    for (const issue of selected) grants.set(issue.id, issue);
                }
                if (options.extraGrant)
                    for (const issue of issues.filter((i) => i.rank === 0)) grants.set(issue.id, issue);
                const sorted = [...grants.values()]
                    .filter(matches)
                    .sort((a, b) => (a.rank - b.rank) * (options.desc ? -1 : 1) || a.id.localeCompare(b.id));
                const visible = options.after
                    ? sorted.filter((r) =>
                          r.rank === 0 ? r.id > id : options.desc ? r.rank < 0 : r.rank > 0
                      )
                    : sorted.slice(options.offset);
                const expected = visible
                    .slice(0, options.limit)
                    .map(({ secret, ...row }) => (options.admin ? { ...row, secret } : row));
                for (const strategy of strategies) {
                    const { source } = reader(ir, { Project: projects, Issue: issues });
                    const rows = yield* evaluatePolicyView(
                        source,
                        { user },
                        undefined,
                        strategy
                    ).tx.loadSubset("Issue", query);
                    expect(rows.map((r) => r.value)).toEqual(expected);
                }
            }),
        { arbitrary: { runs: 120 } }
    );

    it.effect("pages root issues through selective projects or a small ordered issue prefix", () =>
        Effect.gen(function* () {
            const ir = projectGrants();
            // Denied issues sort before every allowed one in the sparse case.
            // In the dense case the first ordered page already has enough.
            for (const sparse of [true, false])
                for (const sort of [true, false]) {
                    const data = {
                        Project: Array.from({ length: 500 }, (_, i) => ({
                            id: "p" + i,
                            admins: !sparse || i === 499 ? ["alice"] : [],
                        })),
                        Issue: Array.from({ length: 5000 }, (_, i) => {
                            const id = String(i).padStart(5, "0");
                            return { id, title: id, projectId: "p" + Math.floor(i / 10), secret: "hidden" };
                        }),
                    };
                    const query: Scan = {
                        orderBy: sort ? [{ field: scanField("title"), direction: "asc" }] : undefined,
                        limit: 4,
                        offset: 2,
                    };
                    const { source, calls } = reader(ir, data);
                    const view = evaluatePolicyView(source, { user: "alice" });
                    const result = yield* view.tx.loadSubset("Issue", query);
                    const start = sparse ? 4992 : 2;
                    expect(result.map((row) => row.value)).toEqual(
                        data.Issue.slice(start, start + 4).map(({ id, title }) => ({ id, title }))
                    );
                    const seen = (objectType: string) =>
                        calls.filter((c) => c.objectType === objectType).reduce((n, c) => n + c.returned, 0);
                    expect(seen("Project")).toBeLessThan(40);
                    expect(seen("Issue")).toBeLessThan(40);
                    if (sparse)
                        expect(calls.map((c) => [c.objectType, c.query?.limit, c.returned])).toContainEqual([
                            "Issue",
                            6,
                            6,
                        ]);
                }
        })
    );
    it("tests a keyed child against its one project without reading the other grants", async () => {
        const ir = projectGrants();
        const data = {
            Project: Array.from({ length: 1000 }, (_, i) => ({
                id: "p" + i,
                admins: i === 500 ? [] : ["alice"],
            })),
            Issue: [
                { id: "mine", projectId: "p123", title: "Allowed", secret: "private" },
                { id: "theirs", projectId: "p500", title: "Hidden", secret: "private" },
            ],
        };
        for (const key of ["mine", "theirs", "missing"]) {
            const { source, calls } = reader(ir, data);
            const read = (r: QueryReader, strategy: "rewrite" | "eager") =>
                Effect.runPromise(
                    evaluatePolicyView(r, { user: "alice" }, undefined, strategy).tx.get("Issue", key)
                );
            const rows = await read(source, "rewrite");
            const reference = reader(ir, data);
            expect(rows).toEqual(await read(reference.source, "eager"));
            expect(rows).toEqual(key === "mine" ? { id: "mine", title: "Allowed" } : undefined);
            expect(calls[0]?.objectType).toBe("Issue");
            expect(calls.reduce((total, call) => total + call.returned, 0)).toBeLessThanOrEqual(2);
            expect(reference.calls.reduce((total, call) => total + call.returned, 0)).toBeGreaterThanOrEqual(
                999
            );
        }
    });
    it.effect("a parent grant reads only affected keys and rechecks moved, deleted and hidden children", () =>
        Effect.gen(function* () {
            const ir = projectGrants();
            const project = (id: string) => ({ id, admins: ["alice"] });
            const issue = (id: string, projectId: string) => ({
                id,
                title: id,
                projectId,
                secret: "private",
            });
            const data = {
                Project: [
                    project("one"),
                    project("two"),
                    ...Array.from({ length: 100 }, (_, i) => project(String(i))),
                ],
                Issue: [
                    issue("stay", "one"),
                    issue("gone", "one"),
                    issue("move", "one"),
                    issue("sibling", "one"),
                    issue("outside", "two"),
                    ...Array.from({ length: 100 }, (_, i) => issue("other" + i, String(i))),
                ],
            };
            const { source, calls } = reader(ir, data);
            let version = 0;
            const dirty = new Map<string, Set<Key>>();
            const views = projectionCheckpoints({
                namespace: "test",
                tables: yield* Memory.make(),
                current: Effect.sync(() => version),
                dirty: () => Effect.succeed(dirty),
                wakes: Effect.succeed(Stream.empty),
            });
            yield* views.ensureIndexes;
            const bind = () => views.bind("alice", source, ir, { user: "alice" });
            const first = yield* bind().pull({});
            expect(first.commits[0]?.changes).toHaveLength(207);
            const edit = Effect.fnUntraced(function* (cursor: string) {
                calls.length = 0;
                version++;
                const page = yield* bind().pull({ cursor });
                expect(calls.length).toBeLessThan(7);
                expect(calls.reduce((n, call) => n + call.returned, 0)).toBeLessThan(16);
                return page;
            });
            // The FK is not a readable property. A moved row has to be checked
            // independently even when it no longer matches the changed parent.
            dirty.set("Project", new Set(["one"]));
            dirty.set("Issue", new Set(["move", "gone", "outside"]));
            data.Project[0]!.admins = [];
            data.Issue[2] = { ...issue("move", "two"), title: "new" };
            data.Issue.splice(1, 1);
            data.Issue[3] = issue("outside", "one");
            const second = yield* edit(first.cursor);
            const changes = second.commits.flatMap((c) => c.changes);
            expect(
                changes
                    .filter((c) => c.kind === "delete")
                    .map((c) => c.key)
                    .sort()
            ).toEqual(["gone", "one", "outside", "sibling", "stay"]);
            expect(changes.filter((c) => c.kind === "put")).toEqual([
                { kind: "put", objectType: "Issue", key: "move", value: { id: "move", title: "new" } },
            ]);
            dirty.delete("Issue");
            data.Project[0]!.admins = ["bob"];
            expect((yield* edit(second.cursor)).commits).toEqual([]);
            data.Project[0]!.admins = ["alice"];
            const grant = yield* edit(second.cursor);
            expect(grant.commits.flatMap((c) => c.changes.map((r) => r.key)).sort()).toEqual([
                "one",
                "outside",
                "sibling",
                "stay",
            ]);
        })
    );

    it.effect("a bounded probe revokes and restores all children, including matches beyond the probe", () =>
        Effect.gen(function* () {
            const ir = projectGrants();
            const parent = { id: "one", admins: ["alice"] };
            const data = {
                Project: [parent],
                Issue: Array.from({ length: grantKeyLimit + 5 }, (_, i) => ({
                    id: String(i),
                    projectId: "one",
                    title: "ok",
                })),
            };
            const { source, calls } = reader(ir, data);
            let revision = 0;
            const view = projectionCheckpoints({
                namespace: "large",
                tables: yield* Memory.make(),
                current: Effect.sync(() => revision),
                dirty: () => Effect.succeed(new Map<string, Set<Key>>([["Project", new Set(["one"])]])),
                wakes: Effect.succeed(Stream.empty),
            });
            yield* view.ensureIndexes;
            const feed = view.bind("alice", source, ir, { user: "alice" });
            const all = yield* feed.pull({});
            expect(all.commits[0]?.changes).toHaveLength(data.Issue.length + 1);
            parent.admins = [];
            revision++;
            calls.length = 0;
            const none = yield* feed.pull({ cursor: all.cursor });
            expect(none.commits[0]?.changes).toHaveLength(data.Issue.length + 1);
            expect(none.commits[0]?.changes.every((c) => c.kind === "delete")).toBe(true);
            expect(calls.filter((c) => c.objectType === "Issue")).toHaveLength(1);
            // The previous view now has no children. The probe uses the
            // smaller bound and must discard its partial result entirely.
            revision++;
            parent.admins = ["alice"];
            calls.length = 0;
            const restored = yield* feed.pull({ cursor: none.cursor });
            expect(calls.some((c) => c.returned === grantKeyLimit + 1)).toBe(true);
            expect(restored.commits[0]?.changes).toEqual(all.commits[0]?.changes);
        })
    );

    it("does not narrow a grant with a competing path, second parent read or window", () => {
        const ir = projectGrants();
        const select = ir.policy!.objects.select;
        const root = select[0]!;
        if (root.kind !== "sub") throw new Error("Expected a project grant");
        const parent = root.value.query;
        expect(grantImpact(ir, "Issue").via).toEqual({
            parent: "Project",
            primaryKey: "id",
            field: "projectId",
        });
        parent.page = { limit: 1 };
        expect(grantImpact(ir, "Issue").via).toBeUndefined();
        delete parent.page;
        select.push(
            sub("other", {
                from: { source: { objectType: "Issue" }, binding: "i" },
                select: [selectField("id", field("i", "id"))],
            })
        );
        expect(grantImpact(ir, "Issue").via).toBeUndefined();
        select.pop();
        parent.where = exists({
            from: { source: { objectType: "Project" }, binding: "witness" },
            where: contains(field("witness", "admins"), currentUser()),
            select: [],
        });
        expect(grantImpact(ir, "Issue").via).toBeUndefined();
    });

    it("rewrites a keyed request into policy scans instead of acquiring all authorized rows", async () => {
        const ir = definition();
        ir.policy = {
            objects: {
                select: [
                    sub("issues", {
                        from: { source: { objectType: "Issue" }, binding: "i" },
                        select: fields("i"),
                    }),
                ],
            },
        };
        const issues = Array.from({ length: 1000 }, (_, i) => ({
            id: `i${i}`,
            title: "Title",
            projectId: "p0",
            rank: i,
            secret: "private",
        }));
        const counts: number[] = [];
        for (const strategy of strategies) {
            const { source, calls } = reader(ir, { Issue: issues });
            const rows = await Effect.runPromise(
                evaluatePolicyView(source, { user: "user" }, undefined, strategy).tx.get("Issue", "i123")
            );
            expect(rows).toEqual({ id: "i123", title: "Title", projectId: "p0", rank: 123 });
            counts.push(calls.reduce((n, c) => n + c.returned, 0));
        }
        expect(counts).toEqual([1, 1000]);
    });

    it("does not narrow an ancestor away from a same-type descendant grant", async () => {
        const ir = definition();
        ir.policy = {
            objects: {
                select: [
                    sub("parents", {
                        from: { source: { objectType: "Issue" }, binding: "parent" },
                        where: eq(field("parent", "id"), literal("parent")),
                        select: [
                            selectField("id", field("parent", "id")),
                            selectField("title", field("parent", "title")),
                            sub("children", {
                                from: { source: { objectType: "Issue" }, binding: "child" },
                                where: eq(field("child", "projectId"), field("parent", "id")),
                                select: [
                                    selectField("id", field("child", "id")),
                                    selectField("title", field("child", "title")),
                                ],
                            }),
                        ],
                    }),
                ],
            },
        };
        for (const strategy of strategies) {
            const { source } = reader(ir, {
                Issue: [
                    { id: "parent", title: "Parent", projectId: "" },
                    { id: "child", title: "Child", projectId: "parent" },
                ],
            });
            expect(
                await Effect.runPromise(
                    evaluatePolicyView(source, { user: "user" }, undefined, strategy).tx.get("Issue", "child")
                )
            ).toEqual({ id: "child", title: "Child" });
        }
    });

    it("preserves first-match selection branches and refuses hidden-field probes before reading", async () => {
        const ir = definition();
        ir.policy = {
            objects: {
                select: [
                    selectCase({
                        branches: [
                            { condition: literal(true), select: [] },
                            {
                                condition: literal(true),
                                select: [
                                    sub("issues", {
                                        from: { source: { objectType: "Issue" }, binding: "i" },
                                        select: fields("i"),
                                    }),
                                ],
                            },
                        ],
                    }),
                ],
            },
        };
        for (const strategy of strategies) {
            const { source, calls } = reader(ir, {
                Issue: [{ id: "i", title: "Hidden", rank: 1, projectId: "p", secret: "private" }],
            });
            const view = evaluatePolicyView(source, { user: "user" }, undefined, strategy);
            expect(await Effect.runPromise(view.tx.get("Issue", "i"))).toBeUndefined();
            const before = calls.length;
            const result = await Effect.runPromise(
                Effect.result(view.tx.loadSubset("Issue", { where: scanEq(scanField("secret"), "private") }))
            );
            expect(result._tag).toBe("Failure");
            expect(calls).toHaveLength(before);
        }
    });
});

it("narrows a token's Post Approval/Bid grant while preserving the final caller window", async () => {
    const ir: OntologyIR = {
        types: [],
        linkTypes: [],
        actionTypes: [],
        functions: [],
        context: { type: Type.struct({ fields: [property("approvalId")] }) },
        objectTypes: [
            {
                name: "PostApproval",
                displayName: "Post Approval",
                pluralDisplayName: "Post Approvals",
                primaryKey: "id",
                properties: [property("id")],
            },
            {
                name: "Bid",
                displayName: "Bid",
                pluralDisplayName: "Bids",
                primaryKey: "id",
                properties: [
                    property("id"),
                    property("approvalId"),
                    property("status"),
                    property("rank", Type.integer({})),
                ],
            },
            {
                name: "Post",
                displayName: "Post",
                pluralDisplayName: "Posts",
                primaryKey: "id",
                properties: [property("id")],
            },
        ],
        policy: {
            objects: {
                select: [
                    sub("approval", {
                        from: { source: { objectType: "PostApproval" }, binding: "a" },
                        where: eq(field("a", "id"), context("approvalId")),
                        select: [
                            selectField("id", field("a", "id")),
                            sub("bids", {
                                from: { source: { objectType: "Bid" }, binding: "b" },
                                where: eq(field("b", "approvalId"), field("a", "id")),
                                select: ["id", "approvalId", "status", "rank"].map((name) =>
                                    selectField(name, field("b", name))
                                ),
                            }),
                        ],
                    }),
                    sub("posts", {
                        from: { source: { objectType: "Post" }, binding: "p" },
                        select: [selectField("id", field("p", "id"))],
                    }),
                ],
            },
        },
    };
    const data = {
        PostApproval: [{ id: "approval-42" }, { id: "approval-other" }],
        Bid: [
            { id: "bid-a", approvalId: "approval-42", status: "Waiting", rank: 1 },
            { id: "bid-b", approvalId: "approval-42", status: "Waiting", rank: 2 },
            { id: "bid-c", approvalId: "approval-other", status: "Waiting", rank: 3 },
            { id: "bid-d", approvalId: "approval-42", status: "Done", rank: 4 },
        ],
        Post: [{ id: "post" }],
    };
    const { source, calls } = reader(ir, data);
    const query = {
        where: scanEq(scanField("status"), "Waiting"),
        orderBy: [{ field: scanField("rank"), direction: "desc" as const }],
        limit: 1,
    };
    const planned = await Effect.runPromise(
        evaluatePolicyView(source, { approvalId: "approval-42" }).tx.loadSubset("Bid", query)
    );
    const oracle = await Effect.runPromise(
        evaluatePolicyView(
            reader(ir, data).source,
            { approvalId: "approval-42" },
            undefined,
            "eager"
        ).tx.loadSubset("Bid", query)
    );
    expect(planned).toEqual(oracle);
    expect(planned.map((row) => row.key)).toEqual(["bid-b"]);
    expect(calls.map((call) => call.objectType)).toEqual(["PostApproval", "Bid"]);
    expect(
        evaluateQuery(
            data.PostApproval.map((value) => ({ key: value.id, value })),
            calls[0]!.query
        ).map((row) => row.key)
    ).toEqual(["approval-42"]);
    expect(calls[1]!.returned).toBe(1);
    expect(calls[1]!.query?.limit).toBe(1);
    expect(
        evaluateQuery(
            data.Bid.map((value) => ({ key: value.id, value })),
            calls[1]!.query
        ).map((row) => row.key)
    ).toEqual(["bid-b"]);
});

it("reads only the ordered authorized prefix, then masks fields and applies the caller's offset", async () => {
    const ir = definition();
    ir.policy = {
        objects: {
            select: [
                sub("issues", {
                    from: { source: { objectType: "Issue" }, binding: "i" },
                    where: eq(field("i", "projectId"), literal("visible")),
                    select: [selectField("title", field("i", "title"))],
                }),
            ],
        },
    };
    const issues = [
        { id: "0", title: "A", projectId: "denied", secret: "private" },
        ...["d", "c", "b", "a"].map((id) => ({ id, title: "B", projectId: "visible", secret: "masked" })),
    ];
    const scan: Scan = { orderBy: [{ field: scanField("title") }], offset: 1, limit: 1 };
    const { source, calls } = reader(ir, { Issue: issues });
    const rows = await Effect.runPromise(evaluatePolicyView(source, {}).tx.loadSubset("Issue", scan));
    const eager = evaluatePolicyView(reader(ir, { Issue: issues }).source, {}, undefined, "eager");
    expect(rows).toEqual(await Effect.runPromise(eager.tx.loadSubset("Issue", scan)));
    expect(rows).toEqual([{ key: "b", value: { id: "b", title: "B" } }]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.query?.limit).toBe(2);
    expect(calls[0]?.returned).toBe(2);
    expect(calls[0]?.query?.orderBy?.[0]?.field).toEqual(scanField("title"));
});

it("reads only the authorized rows a cursor page can return, masked as before", async () => {
    const ir = definition();
    ir.policy = {
        objects: {
            select: [
                sub("issues", {
                    from: { source: { objectType: "Issue" }, binding: "i" },
                    where: eq(field("i", "projectId"), literal("visible")),
                    select: [selectField("title", field("i", "title"))],
                }),
            ],
        },
    };
    const issues = [
        ...["a", "b", "c", "d", "e"].map((id) => ({
            id,
            title: "T",
            projectId: "visible",
            secret: "masked",
        })),
        // Denied rows between and after the authorized ones never fill the page.
        { id: "b2", title: "T", projectId: "denied", secret: "private" },
        { id: "c2", title: "T", projectId: "denied", secret: "private" },
        { id: "f", title: "U", projectId: "visible", secret: "masked" },
    ];
    const orderBy = [{ field: scanField("title") }];
    const after = { values: ["T"], key: "b" };
    for (const [scan, keys, pushed] of [
        [{ orderBy, after, limit: 2 }, ["c", "d"], 2],
        [{ orderBy, after, offset: 1, limit: 2 }, ["d", "e"], 3],
        [{ orderBy, after }, ["c", "d", "e", "f"], undefined],
        [{ orderBy, after, limit: 0 }, [], 0],
    ] as const) {
        const { source, calls } = reader(ir, { Issue: issues });
        const rows = await Effect.runPromise(evaluatePolicyView(source, {}).tx.loadSubset("Issue", scan));
        expect(rows).toEqual(keys.map((id) => ({ key: id, value: { id, title: id === "f" ? "U" : "T" } })));
        expect(calls).toHaveLength(1);
        expect(calls[0]!.query).toMatchObject({ after, orderBy: [{ field: scanField("title") }] });
        expect(calls[0]!.query?.limit).toBe(pushed);
        expect(calls[0]!.returned).toBe(pushed ?? keys.length);
    }
    // A cursor compares its order's values, so it needs the same access as ordering by them.
    const { source, calls } = reader(ir, { Issue: issues });
    await expect(
        Effect.runPromise(
            evaluatePolicyView(source, {}).tx.loadSubset("Issue", {
                orderBy: [{ field: scanField("secret") }],
                after: { values: ["masked"], key: "a" },
                limit: 1,
            })
        )
    ).rejects.toMatchObject({ kind: "Forbidden" });
    expect(calls).toHaveLength(0);
});

const scalar = Schema.Literals(["A", "B", "C"]);
const rank = Schema.optional(Schema.NullOr(Schema.Literals([0, 1, 2])));
const keys = Schema.Literals(["a", "b", "c", "d", "e", "f", "g"]);
it.effect.prop(
    "a cursor page has the same rows and masks as evaluating every grant in full",
    [
        Schema.Array(
            Schema.Struct({
                id: keys,
                title: scalar,
                rank,
                projectId: Schema.Literals(["p1", "p1", "p1", "p2", "denied"]),
            })
        ).check(Schema.isMinLength(4), Schema.isMaxLength(16)),
        Schema.Struct({
            grants: Schema.Literals([
                "flat",
                "residual",
                "windowed",
                "limited",
                "conditional",
                "nested",
                "siblings",
                "additional",
            ]),
            first: Schema.Literals(["title", "rank"]),
            terms: Schema.Literals([1, 2]),
            direction: Schema.Literals(["asc", "desc"]),
            nulls: Schema.optional(Schema.Literals(["first", "last"])),
            after: Schema.optional(Schema.Struct({ title: scalar, rank, key: keys })),
            limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 }))),
            offset: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 }))),
            where: Schema.optional(Schema.Literals(["title", "rank"])),
        }),
    ],
    ([generated, request]) =>
        Effect.gen(function* () {
            const ir = definition();
            ir.objectTypes[1]!.properties.find((p) => p.name === "rank")!.type = Type.optional({
                type: Type.integer({}),
            });
            const grant = (name: string, project: string, change: Partial<QueryIR> = {}) =>
                sub(name, {
                    from: { source: { objectType: "Issue" }, binding: name },
                    where: eq(field(name, "projectId"), literal(project)),
                    ...change,
                    select: [
                        selectField("title", field(name, "title")),
                        selectField("rank", field(name, "rank")),
                        ...(change.select ?? []),
                    ],
                });
            const flat = grant("i", "p1");
            const shapes: Record<typeof request.grants, readonly QuerySelection[]> = {
                flat: [flat],
                additional: [flat],
                // A filter storage cannot apply, so the executor must window what it accepts.
                residual: [
                    grant("i", "p1", {
                        where: eq(
                            Expression.coalesce({
                                expressions: [field("i", "projectId"), literal("none")],
                            }),
                            literal("p1")
                        ),
                    }),
                ],
                windowed: [
                    grant("i", "p1", {
                        orderBy: [{ expression: field("i", "title"), direction: "desc" }],
                        page: { limit: 2 },
                    }),
                ],
                limited: [grant("i", "p1", { page: { limit: 2 } })],
                conditional: [
                    grant("i", "p1", {
                        select: [
                            selectCase({
                                branches: [
                                    {
                                        condition: eq(field("i", "title"), literal("A")),
                                        select: [selectField("secret", field("i", "secret"))],
                                    },
                                ],
                            }),
                        ],
                    }),
                ],
                nested: [
                    grant("i", "p1", {
                        select: [grant("j", "p2", { where: eq(field("j", "title"), field("i", "title")) })],
                    }),
                ],
                siblings: [flat, grant("j", "p2", { select: [selectField("secret", field("j", "secret"))] })],
            };
            ir.policy = { objects: { select: [...shapes[request.grants]] } };
            const options =
                request.grants === "additional"
                    ? { additionalObjects: { select: [grant("j", "p2")] } }
                    : undefined;
            const data = {
                Issue: [...new Map(generated.map((row) => [row.id, { ...row, secret: "s" }])).values()],
            };
            const names = (
                request.first === "title" ? (["title", "rank"] as const) : (["rank", "title"] as const)
            ).slice(0, request.terms);
            const { direction, nulls, after, limit, offset, where } = request;
            const scan: Scan = {
                orderBy: names.map((name) => ({ field: scanField(name), direction, nulls })),
                limit,
                offset,
                ...(after ? { after: { values: names.map((name) => after[name]), key: after.key } } : {}),
                ...(where
                    ? {
                          where:
                              where === "title" ? scanEq(scanField("title"), "A") : lt(scanField("rank"), 2),
                      }
                    : {}),
            };
            const planned = reader(ir, data);
            const load = (source: QueryReader, strategy: (typeof strategies)[number]) =>
                evaluatePolicyView(source, {}, options, strategy).tx.loadSubset("Issue", scan);
            const rows = yield* load(planned.source, "rewrite");
            expect(rows).toEqual(yield* load(reader(ir, data).source, "eager"));
            const pages = planned.calls.filter(({ query }) => query?.after || query?.limit !== undefined);
            if (request.grants !== "flat" || where === "rank") {
                // Only a grant's own page may reach storage: the caller's would drop rows
                // another grant, an inexact filter or the mask still decides about.
                if (request.grants !== "windowed" && request.grants !== "limited") expect(pages).toEqual([]);
            } else if (after || limit !== undefined) {
                expect(planned.calls).toEqual(pages);
                if (limit !== undefined)
                    expect(pages[0]!.returned).toBeLessThanOrEqual(limit + (offset ?? 0));
            }
        }),
    { arbitrary: { runs: 1000, seed: "policy-cursor-v1" } }
);

it("leaves the caller's window outside multiple grants and an inexact caller filter", async () => {
    const ir = definition();
    const grant = (name: string, project: string) =>
        sub(name, {
            from: { source: { objectType: "Issue" }, binding: "i" },
            where: eq(field("i", "projectId"), literal(project)),
            select: [selectField("rank", field("i", "rank"))],
        });
    ir.policy = { objects: { select: [grant("first", "p1")] } };
    const extra = { select: [grant("second", "p2")] };
    const data = {
        Issue: [
            { id: "a", rank: 2, projectId: "p1" },
            { id: "b", rank: 1, projectId: "p2" },
            { id: "c", rank: 0, projectId: "p1" },
        ],
    };
    const page = { orderBy: [{ field: scanField("rank") }], offset: 1, limit: 1 };
    const cases = [
        { options: { additionalObjects: extra }, query: page, expected: ["b"] },
        { options: undefined, query: { ...page, where: lt(scanField("rank"), 3) }, expected: ["a"] },
    ];
    for (const { options, query, expected } of cases) {
        const { source, calls } = reader(ir, data);
        const rows = await Effect.runPromise(
            evaluatePolicyView(source, {}, options).tx.loadSubset("Issue", query)
        );
        expect(rows.map((row) => row.key)).toEqual(expected);
        expect(calls.every((call) => call.query?.limit === undefined)).toBe(true);
    }
});
it.effect.prop(
    "scheduled issue reads include every project grant while project reads ignore unrelated issue edits",
    [Schema.Array(Schema.Boolean).check(Schema.isMaxLength(10))],
    ([random]) =>
        Effect.gen(function* () {
            const runtime = yield* makeTestRuntime(memoryRuntimeFixture("user", "notifications"));
            const owner = yield* makeOwnedBackend({ ir: projectGrants() }).pipe(
                Effect.provideService(Runtime, runtime)
            );
            const events = Table.make<number>({ name: "events" });
            const watch = (name: string) =>
                owner.storage.observeWrites(objectDocument([objectSubset(name)]), {
                    tables: runtime.tables,
                    inTransaction: () =>
                        Effect.gen(function* () {
                            const previous = yield* runtime.tables.get(events, name);
                            yield* runtime.tables.put(events, name, (previous ?? 0) + 1);
                        }),
                });
            yield* watch("Project");
            yield* watch("Issue");
            let projects = 0;
            let issues = 0;
            for (const grant of [false, true, ...random]) {
                if (grant) projects++;
                issues++;
                const update = (tx: OwnedStorageTransaction) =>
                    grant
                        ? tx.put("Project", { id: "p", admins: projects % 2 ? ["sam"] : [] })
                        : tx.put("Issue", {
                              id: "i",
                              projectId: "p",
                              title: String(issues),
                              rank: issues,
                              secret: "redacted",
                          });
                expect(
                    yield* Effect.flip(
                        runtime.tables.withTransaction(
                            owner.storage
                                .inTransaction(update)
                                .pipe(Effect.andThen(Effect.fail("rolled back")))
                        )
                    )
                ).toBe("rolled back");
                yield* owner.storage.transaction(update);
                expect((yield* runtime.tables.get(events, "Project")) ?? 0).toBe(projects);
                expect(yield* runtime.tables.get(events, "Issue")).toBe(issues);
            }
        }).pipe(Effect.scoped)
);

it("only unconditional roots extend guaranteed fields beyond the intersection of grants", async () => {
    const ir = definition();
    const pub = sub("public", {
        from: { source: { objectType: "Issue" }, binding: "p" },
        select: [selectField("id", field("p", "id"))],
    });
    const extra = {
        from: { source: { objectType: "Issue" }, binding: "i" },
        select: [selectField("title", field("i", "title")), selectField("secret", field("i", "secret"))],
    };
    const grant = sub("extra", extra);
    for (const selection of [
        selectCase({ branches: [{ condition: eq(currentUser(), literal("admin")), select: [grant] }] }),
        sub("filtered", { ...extra, where: eq(field("i", "id"), literal("x")) }),
        sub("paged", { ...extra, page: { limit: 1 } }),
        sub("one", extra, "one"),
        sub("nested", { from: { source: { objectType: "Project" }, binding: "r" }, select: [grant] }),
    ]) {
        ir.policy = { objects: { select: [pub, selection] } };
        expect(policyProperties(ir).guaranteed.get("Issue")).toEqual(new Set(["id"]));
    }
    for (const select of [
        [pub, grant],
        [grant, pub],
    ]) {
        ir.policy = { objects: { select } };
        expect(policyProperties(ir).guaranteed.get("Issue")).toEqual(new Set(["id", "title", "secret"]));
        const { source } = reader(ir, {
            Issue: [
                { id: "x", title: "First", secret: "A" },
                { id: "y", title: "Other", secret: "B" },
            ],
        });
        for (const strategy of strategies) {
            const view = evaluatePolicyView(source, { user: "worker" }, undefined, strategy);
            const rows = await Effect.runPromise(
                view.tx.loadSubset("Issue", { where: scanEq(scanField("secret"), "B") })
            );
            expect(rows.map((row) => row.key)).toEqual(["y"]);
        }
    }
});

it("a complete static action grant reads the requested key once and still masks other properties", async () => {
    const ir = definition();
    const select = (name: string, fields: string[], where?: ReturnType<typeof eq>) =>
        sub(name, {
            from: { source: { objectType: "Issue" }, binding: "it" },
            where,
            select: fields.map((p) => selectField(p, field("it", p))),
        });
    ir.policy = {
        objects: { select: [select("personal", ["id", "title"], eq(field("it", "id"), literal("a")))] },
    };
    const granted = { additionalObjects: { select: [select("inside", ["id", "title"])] } };
    const { source, calls } = reader(ir, {
        Issue: [
            { id: "a", title: "First", secret: "s1" },
            { id: "b", title: "Second", secret: "s2" },
        ],
    });
    const expected = await Effect.runPromise(
        evaluatePolicyView(source, {}, granted, "eager").tx.get("Issue", "b")
    );
    calls.length = 0;
    const view = evaluatePolicyView(source, {}, granted);
    const row = await Effect.runPromise(view.tx.get("Issue", "b"));
    expect(row).toEqual(expected);
    expect(row).toEqual({ id: "b", title: "Second" });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.returned).toBe(1);
    expect(
        await Effect.runPromise(
            Effect.isFailure(view.tx.loadSubset("Issue", { where: scanEq(scanField("secret"), "s1") }))
        )
    ).toBe(true);
    expect(calls).toHaveLength(1);
    // A separate operation with ordinary access cannot reuse this proof.
    expect(await Effect.runPromise(evaluatePolicyView(source, {}).tx.get("Issue", "b"))).toBeUndefined();
});

it("guarantees only selections present in every conditional projection", async () => {
    const ir = definition();
    const title = selectField("title", field("item", "title"));
    const secret = selectField("secret", field("item", "secret"));
    const condition = eq(currentUser(), literal("admin"));
    for (const otherwise of [[title], undefined]) {
        ir.policy = {
            objects: {
                select: [
                    sub("visible", {
                        from: { source: { objectType: "Issue" }, binding: "item" },
                        select: [
                            selectCase({
                                branches: [{ condition, select: [title, secret] }],
                                else: otherwise,
                            }),
                        ],
                    }),
                ],
            },
        };
        const fields = policyProperties(ir);
        expect(fields.guaranteed.get("Issue")).toEqual(new Set(otherwise ? ["id", "title"] : ["id"]));
        const { source } = reader(ir, {
            Issue: [{ id: "1", title: "Open", secret: "Internal" }],
        });
        for (const strategy of strategies) {
            for (const user of ["admin", "reader"]) {
                const view = evaluatePolicyView(source, { user }, undefined, strategy);
                const query = view.tx.loadSubset("Issue", { where: scanEq(scanField("title"), "Open") });
                const result = await Effect.runPromise(
                    Effect.match(query, {
                        onFailure: (error) => error.kind,
                        onSuccess: (rows) => rows.map((row) => row.value),
                    })
                );
                expect(result).toEqual(
                    otherwise
                        ? [{ id: "1", title: "Open", ...(user === "admin" && { secret: "Internal" }) }]
                        : "Forbidden"
                );
            }
        }
    }
});
