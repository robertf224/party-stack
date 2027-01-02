import { it } from "@effect/vitest";
import { schema as s } from "@party-stack/ontology-spec";
import { compileQuery, count, eq, exists, queryBuilder } from "@party-stack/ontology-spec/query";
import { Effect } from "effect";
import { planIncremental } from "./plan.js";
import { QueryInput } from "./queryInput.js";

const tasks = s.ontology({
    id: "tasks",
    objectTypes: {
        Item: s.objectType({ primaryKey: "id", properties: { id: s.string(), assignee: s.string() } }),
    },
});
const users = s.ontology({
    id: "people",
    objectTypes: {
        Item: s.objectType({ primaryKey: "login", properties: { login: s.string(), label: s.string() } }),
    },
});
const primary = queryBuilder<typeof tasks.Type>();
const people = queryBuilder<typeof users.Type>("people");
const limits = { maxOverfetchFactor: 2, maxUnboundedRows: 10 };
const source = {
    ir: tasks,
    sources: { people: users },
    sourceLimits: () => ({ ...limits, maxUnboundedRows: 2 }),
};

it.effect("each alias resolves its own primary key and read budget", ({ expect }) =>
    Effect.gen(function* () {
        const { document } = compileQuery(
            people.from({ u: "Item" }).select(({ u }) => ({ display: u.label }))
        );
        const plan = yield* planIncremental(source, document, { readFrom: "replica" }, limits);
        if (plan?.kind !== "flat") throw new Error("Expected a single incremental demand");
        expect(plan.request.ontology).toBe("people");
        expect(plan.request.probe).toBe(3);
        expect(plan.request.check?.(3)?.kind).toBeDefined();
        const linked = primary.from({ t: "Item" }).select(({ t }) => ({
            login: t.assignee,
            user: people
                .from({ u: "Item" })
                .where(({ u }) => eq(t.assignee, u.login))
                .select(({ u }) => ({ label: u.label }))
                .first(),
        }));
        const join = yield* planIncremental(
            source,
            compileQuery({ linked }).document,
            { readFrom: "replica" },
            limits
        );
        if (join?.kind !== "relations") throw new Error("Expected a cross-source incremental correlation");
        const demands: unknown[] = [];
        const evaluate = yield* join.evaluate(({ scan, ontology, probe }) => {
            demands.push([ontology, scan.objectType, probe]);
            const rows = new QueryInput();
            rows.apply({
                rows: [
                    {
                        key: "same",
                        value: ontology ? { login: "same", label: "Alex" } : { id: "same", assignee: "same" },
                    },
                ],
                removed: [],
                reset: true,
            });
            return Effect.succeed(rows);
        });
        expect(demands).toEqual([
            [undefined, "Item", 11],
            ["people", "Item", undefined],
        ]);
        expect(evaluate()).toMatchObject({
            linked: {
                kind: "rows",
                rows: [{ key: "same", value: { login: "same", user: { label: "Alex" } } }],
            },
        });
    })
);

it.effect("local semijoins and grouped reads keep the alias on each input", ({ expect }) =>
    Effect.gen(function* () {
        const membership = primary
            .from({ t: "Item" })
            .where(({ t }) => exists(people.from({ u: "Item" }).where(({ u }) => eq(t.assignee, u.login))));
        const tally = people
            .from({ u: "Item" })
            .groupBy(({ u }) => ({ name: u.label }))
            .select(({ name }) => ({ name, n: count() }));
        const empty = new QueryInput();
        empty.apply({ reset: true, rows: [], removed: [] });
        for (const [doc, aliases] of [
            [compileQuery(membership).document, [undefined, "people"]],
            [compileQuery(tally).document, ["people"]],
        ] as const) {
            const plan = yield* planIncremental(source, doc, { readFrom: "local" });
            if (plan?.kind !== "relations") throw new Error("Expected incremental execution");
            const named: (string | undefined)[] = [];
            const commit = yield* plan.evaluate(({ ontology }) => {
                named.push(ontology);
                return Effect.succeed(empty);
            });
            commit();
            expect(named).toEqual(aliases);
        }
    })
);
