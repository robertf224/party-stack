import { it } from "@effect/vitest";
import { Expression, Type as IRType, type OntologyIR, type QueryDocument } from "@party-stack/ontology-spec";
import * as q from "@party-stack/ontology-spec/query/ir";
import { Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import { Temporal } from "temporal-polyfill";
import { expect, test } from "vitest";
import { durableOracle } from "./durableOracle.js";
import { QueryInput, type SourceRow } from "./queryInput.js";
import { queryOracle, relationQuery, clockOracle } from "./queryOracle.js";
import type { Key } from "@party-stack/ontology-storage";

const ir: OntologyIR = {
    linkTypes: [
        {
            source: { objectType: "Task", name: "tasks", displayName: "Tasks" },
            target: { objectType: "Project", name: "project", displayName: "Project" },
            foreignKey: "owner",
            cardinality: "many",
        },
    ],
    types: [],
    functions: [],
    actionTypes: [],
    objectTypes: ["Task", "Project"].map((name) => ({
        name,
        displayName: name,
        pluralDisplayName: name + "s",
        primaryKey: "id",
        properties: ["id", "label", ...(name === "Task" ? ["owner"] : [])].map((name) => ({
            name,
            displayName: name,
            type: IRType.string({}),
        })),
    })),
};
const select = (binding: string) => ["label", "id"].map((key) => q.selectField(key, q.field(binding, key)));
const query = (windowed: boolean, inverse: boolean) => ({
    select: [
        q.sub("root", {
            from: { binding: "p", source: { objectType: inverse ? "Task" : "Project" } },
            orderBy: [{ expression: q.field("p", "label"), direction: "desc" as const }],
            select: [
                ...select("p"),
                q.sub(
                    "related",
                    {
                        from: {
                            binding: "c",
                            source: q.related(q.local("p"), inverse ? "project" : "tasks"),
                        },
                        where: q.ne(q.field("c", "label"), q.literal("3")),
                        ...(inverse
                            ? { page: { limit: 1 } }
                            : windowed
                              ? { page: { limit: 2, offset: 1 } }
                              : {}),
                        orderBy: [{ expression: q.field("c", "label"), direction: "asc" as const }],
                        select: select("c"),
                    },
                    inverse ? "one" : "many"
                ),
            ],
        }),
    ],
});
const put = (rows: Map<Key, SourceRow>, id: string, label: string, owner?: string) =>
    rows.set(id, { key: id, value: { id, label, ...(owner !== undefined ? { owner } : {}) } });
const edit = Schema.Struct({
    parent: Schema.Boolean,
    remove: Schema.Boolean,
    id: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 13 })),
    label: Schema.Literals(["0", "1", "2", "3"]),
    owner: Schema.Literals(["p0", "p1", "p2", "p3", "p4", "missing"]),
});
const scenario = Schema.Struct({
    inverse: Schema.Boolean,
    windowed: Schema.Boolean,
    commits: Schema.Array(
        Schema.Struct({
            edits: Schema.Array(edit).check(Schema.isMinLength(1), Schema.isMaxLength(5)),
            retry: Schema.Boolean,
            replacement: Schema.Boolean,
        })
    ).check(Schema.isMinLength(4), Schema.isMaxLength(12)),
});

const exercise = (document: QueryDocument, trial: Schema.Schema.Type<typeof scenario>, local = false) =>
    Effect.gen(function* () {
        const inputs = document.inputs ? { omit: "3" } : undefined;
        const plan = yield* relationQuery(
            { ir, context: {} },
            document,
            local ? { readFrom: "local", inputs } : {}
        );
        if (!plan) throw new Error("Expected a maintained join");
        const projects = new Map<Key, SourceRow>(),
            tasks = new Map<Key, SourceRow>();
        for (let n = 0; n < 5; n++) put(projects, "p" + n, String(n % 2));
        for (let n = 0; n < 14; n++) put(tasks, "t" + n, String(n % 3), "p" + (n % 3));
        const rows = (name: string) => [...(name === "Task" ? tasks : projects).values()];
        const tick = queryOracle(ir, document, plan, rows, inputs);
        const cold = yield* durableOracle(ir, document, (row) => String(row.id), rows, inputs);
        yield* tick(true, false);
        yield* cold.advance(null);
        for (const commit of trial.commits) {
            const changes = new Map<string, { objectType: string; key: string }>();
            for (const event of commit.edits) {
                const { parent, id, label, owner } = event;
                const target = parent ? projects : tasks;
                const key = parent ? "p" + (id % 5) : "t" + id;
                changes.set(key, { objectType: parent ? "Project" : "Task", key });
                if (event.remove) target.delete(key);
                else put(target, key, label, parent ? undefined : owner);
                if (commit.retry) yield* tick(false, true);
            }
            yield* tick(commit.replacement, false);
            yield* cold.advance([...changes.values()], { crash: commit.retry });
        }
    });

it.effect.prop(
    "incremental correlations match reference execution after moves, window shifts, retries and shared-key churn",
    [scenario],
    ([trial]) => exercise(query(trial.windowed, trial.inverse), trial),
    { timeout: 30_000 }
);

const membership = (
    inverse: boolean,
    negative: boolean,
    windowed: boolean,
    offset: number,
    include: boolean,
    second: boolean
) => {
    const predicate = (label: string) =>
        q.exists({
            select: [],
            from: { binding: "match", source: q.related(q.local("p"), inverse ? "project" : "tasks") },
            where: q.ne(q.field("match", "label"), label === "3" ? q.input("omit") : q.literal(label)),
            ...(offset ? { page: { offset, limit: 2 } } : {}),
        });
    const term = predicate("3");
    const template = query(windowed, inverse).select[0]!;
    if (template.kind !== "sub") throw new Error("Expected a subquery");
    return {
        inputs: [{ name: "omit", displayName: "Omit", type: IRType.string({}) }],
        select: [
            q.sub("root", {
                ...template.value.query,
                select: include ? template.value.query.select : select("p"),
                page: windowed ? { limit: 2, offset: 1 } : undefined,
                where: q.and(
                    q.ne(q.field("p", "label"), q.literal("2")),
                    negative ? q.not(term) : term,
                    ...(second ? [predicate("0")] : [])
                ),
            }),
        ],
    };
};

it.effect.prop(
    "existence filters track membership, last matches, shared owners, retries and page boundaries",
    [scenario, Schema.Boolean, Schema.Boolean, Schema.Boolean, Schema.Boolean],
    ([trial, negative, offset, include, second]) =>
        exercise(
            membership(trial.inverse, negative, trial.windowed, offset ? 1 : 0, include, second),
            trial,
            true
        ),
    { timeout: 30000 }
);
it.effect("maintaining local existence never widens a parent request on remote reads", () =>
    Effect.gen(function* () {
        const document = membership(false, false, true, 0, false, false);
        for (const readFrom of [undefined, "replica", "committed"] as const)
            expect(
                yield* relationQuery({ ir, context: {} }, document, { readFrom, inputs: { omit: "3" } })
            ).toBeUndefined();
    })
);

test("a held input retains the original row until commit, even across an intermediate reset", () => {
    const input = new QueryInput();
    const row = (owner: string) => ({ key: "a", value: { owner } });
    input.apply({ reset: true, revision: 1, rows: [row("A")], removed: [] });
    input.before.clear();
    input.apply({ reset: false, revision: 2, rows: [row("B")], removed: [] });
    input.apply({ reset: true, revision: 3, rows: [], removed: [] });
    input.apply({ reset: false, revision: 4, rows: [row("C")], removed: [] });
    expect(input.before.get("a")).toEqual(row("A"));
    expect(input.snapshot()).toEqual([row("C")]);
});

test("cutting a key from the first page of a join leaves later batches live, and a shared key remains demanded", async () => {
    const plan = await Effect.runPromise(relationQuery({ ir, context: {} }, query(false, true), {}));
    if (!plan) throw new Error("Expected maintained lookup");
    const tasks = new Map<Key, SourceRow>();
    for (let n = 0; n < 1000; n++) put(tasks, "t" + n, "0", "p" + n);
    put(tasks, "extra", "0", "p0");
    const root = new QueryInput();
    const children = new Map<string, QueryInput>();
    let revision = 0;
    const evaluate = (removed: string[]) => {
        root.apply({
            reset: !revision,
            rows: revision ? [] : [...tasks.values()],
            removed,
            revision: revision++,
        });
        const scans = new Set<string>();
        const commit = Effect.runSync(
            plan(({ scan }) =>
                Effect.sync(() => {
                    if (scan.objectType === "Task") return root;
                    const id = JSON.stringify(scan);
                    scans.add(id);
                    if (!children.has(id)) children.set(id, new QueryInput());
                    return children.get(id)!;
                })
            )
        );
        commit();
        root.before.clear();
        return scans;
    };
    const initial = evaluate([]);
    expect(initial.size).toBe(4);
    expect(evaluate(["t0"])).toEqual(initial);
    const changed = evaluate(["extra"]);
    expect(changed.size).toBe(4);
    expect([...initial].filter((id) => !changed.has(id))).toHaveLength(1);
    expect([...changed].join("")).not.toContain('"p0"');
});

it.effect(
    "a clock admits and drops parents while retaining their child windows",
    ({ expect }) =>
        Effect.gen(function* () {
            const projects: SourceRow[] = Array.from({ length: 110 }, (_, i) => ({
                key: String(i),
                value: {
                    id: String(i),
                    label: "project-" + i,
                    until: Temporal.Instant.fromEpochMilliseconds(i + 1),
                },
            }));
            const tasks: SourceRow[] = Array.from({ length: 550 }, (_, i) => ({
                key: "task-" + i,
                value: { id: "task-" + i, label: "child-" + i, owner: String(i % projects.length) },
            }));
            const timed = {
                ...ir,
                objectTypes: ir.objectTypes.map((t) =>
                    t.name !== "Project"
                        ? t
                        : {
                              ...t,
                              properties: [
                                  ...t.properties,
                                  { name: "until", displayName: "Until", type: IRType.timestamp({}) },
                              ],
                          }
                ),
            };
            const root = query(true, false).select[0]!;
            if (root.kind !== "sub") throw new Error("expected root");
            const document = {
                select: [
                    q.sub("root", {
                        ...root.value.query,
                        where: q.gt(q.field("p", "until"), Expression.now()),
                    }),
                ],
            };
            const run = clockOracle(timed, document, (t) => (t === "Project" ? projects : tasks));
            yield* run(null);
            yield* TestClock.setTime(1);
            const work = yield* run([]);
            expect(work).toBeLessThan(20);
            projects[0] = {
                key: "0",
                value: { ...projects[0]!.value, until: Temporal.Instant.fromEpochMilliseconds(6) },
            };
            yield* run([{ objectType: "Project", key: "0" }]);
            yield* TestClock.setTime(6);
            tasks[1] = { key: "task-1", value: { ...tasks[1]!.value, owner: "12" } };
            yield* run([{ objectType: "Task", key: "task-1" }]);
        }),
    // Match the other correlation oracles. The reference path scans all
    // children per parent, while the incremental path has its own read budget.
    { timeout: 30_000 }
);
