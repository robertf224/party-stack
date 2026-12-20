import { it } from "@effect/vitest";
import { executeQuery, type QueryReader } from "@party-stack/ontology-backend/query";
import { o, type OntologyIR } from "@party-stack/ontology-spec";
import * as q from "@party-stack/ontology-spec/query/ir";
import { evaluateQuery, type Key } from "@party-stack/ontology-storage";
import { Effect, Schema } from "effect";
import { expect, test } from "vitest";
import { correlatedQuery } from "./correlatedQuery.js";
import { queryMaterializer } from "./queryChanges.js";
import { QueryInput, type SourceRow } from "./queryInput.js";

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
            type: o.string({}),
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

it.effect.prop(
    "incremental correlations match reference execution after moves, window shifts, retries and shared-key churn",
    [scenario],
    ([trial]) =>
        Effect.gen(function* () {
            const document = query(trial.windowed, trial.inverse);
            const plan = yield* correlatedQuery({ ir, context: {} }, document, {});
            if (!plan) throw new Error("Expected a maintained join");
            const projects = new Map<Key, SourceRow>(),
                tasks = new Map<Key, SourceRow>();
            for (let n = 0; n < 5; n++) put(projects, "p" + n, String(n % 2));
            for (let n = 0; n < 14; n++) put(tasks, "t" + n, String(n % 3), "p" + (n % 3));
            const rows = (name: string) => [...(name === "Task" ? tasks : projects).values()];
            const materialized = queryMaterializer();
            const reader: QueryReader = {
                ir,
                loadSubset: (type, scan) => Effect.succeed(evaluateQuery(rows(type), scan)),
            };
            const open = new Map<string, QueryInput>();
            let revision = 0;
            const tick = Effect.fnUntraced(function* (replacement: boolean, retry: boolean) {
                const used = new Set<string>();
                const commit = yield* plan(({ scan }) =>
                    Effect.sync(() => {
                        const key = JSON.stringify(scan);
                        const input = open.get(key) ?? new QueryInput(scan.query);
                        const reset = !open.has(key) || replacement;
                        const fresh = evaluateQuery(rows(scan.objectType), scan.query);
                        const next = new Set(fresh.map((r) => r.key));
                        input.apply({
                            revision,
                            reset,
                            rows: reset ? fresh : fresh.filter((r) => r !== input.current.get(r.key)),
                            removed: reset ? [] : [...input.current.keys()].filter((k) => !next.has(k)),
                        });
                        used.add(key);
                        open.set(key, input);
                        return input;
                    })
                );
                if (retry) return;
                const last = materialized.read();
                const previous = structuredClone(last);
                materialized.apply({ revision, reset: revision === 0, roots: commit() });
                for (const [id, input] of open) {
                    if (!used.has(id)) open.delete(id);
                    else input.before.clear();
                }
                const snapshot = yield* executeQuery(document, { reader, strategy: "reference" });
                expect(materialized.read()).toEqual(snapshot.value);
                expect(last).toEqual(previous);
            });
            yield* tick(true, false);
            for (const commit of trial.commits) {
                revision++;
                for (const event of commit.edits) {
                    const { parent, id, label, owner } = event;
                    const target = parent ? projects : tasks;
                    const key = parent ? "p" + (id % 5) : "t" + id;
                    if (event.remove) target.delete(key);
                    else put(target, key, label, parent ? undefined : owner);
                    if (commit.retry) yield* tick(false, true);
                }
                yield* tick(commit.replacement, false);
            }
        }),
    { timeout: 30_000 }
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
    const plan = await Effect.runPromise(correlatedQuery({ ir, context: {} }, query(false, true), {}));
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
