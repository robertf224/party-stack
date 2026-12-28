import { Temporal } from "temporal-polyfill";
import { describe, expect, it } from "vitest";
import { Type, Expression, validate } from "../ir/index.js";
import { replicaOwner } from "../utils/context.js";
import { certain, uncertain } from "../utils/uncertain.js";
import {
    caseExpression,
    contains,
    user as currentUser,
    eq,
    field,
    gt,
    input,
    literal,
    local,
    lookup,
    selectCase,
    selectField,
    sub,
    validateQueryDocument,
} from "./ir.js";
import { compareValues, equalValues, evaluateOperator } from "./operators.js";
import type { OntologyIR, QueryDocument } from "../ir/generated/types.js";

const string = Type.string({});
const property = (name: string, type: import("../ir/generated/types.js").TypeDef = string) => ({
    name,
    displayName: name,
    type,
});
const definition = (): OntologyIR => ({
    types: [],
    linkTypes: [],
    functions: [],
    user: Type.string({}),
    context: { type: Type.struct({ fields: [property("tenant")] }) },
    objectTypes: [
        {
            name: "Project",
            displayName: "Project",
            pluralDisplayName: "Projects",
            primaryKey: "id",
            properties: [
                property("id"),
                property("title"),
                property("admins", Type.list({ elementType: string })),
            ],
        },
    ],
    actionTypes: [{ name: "save", displayName: "Save", parameters: [property("title")], logic: [] }],
});
const document = (): QueryDocument => ({
    select: [
        sub("projects", {
            from: { source: { objectType: "Project" }, binding: "p" },
            where: contains(field("p", "admins"), currentUser()),
            select: [selectField("id", field("p", "id")), selectField("title", field("p", "title"))],
        }),
    ],
});

describe("query semantic validation", () => {
    it("looks up MAP bindings over input reference lists, but not over row fields", () => {
        const ir = definition();
        const reference = Type.objectReference({ objectType: "Project" });
        ir.objectTypes[0]!.properties.push(property("related", Type.list({ elementType: reference })));
        const titles = (source: ReturnType<typeof input>) =>
            Expression.map({
                source,
                binding: "project",
                body: Expression.getAt({ source: lookup(local("project")), path: ["title"] }),
            });
        const inputs = [property("projects", Type.list({ elementType: reference }))];
        expect(
            validateQueryDocument(ir, { inputs, select: [selectField("titles", titles(input("projects")))] })
        ).toEqual([]);
        expect(
            validateQueryDocument(ir, {
                inputs,
                select: [
                    sub("projects", {
                        from: { source: { objectType: "Project" }, binding: "p" },
                        select: [selectField("titles", titles(field("p", "related")))],
                    }),
                ],
            })
        ).toEqual([expect.objectContaining({ message: expect.stringContaining("use related") })]);
    });

    it("boolean comparisons use the same false-before-true order as storage and preserve uncertainty", () => {
        for (const a of [false, true])
            for (const b of [false, true]) {
                const comparison = Number(a) - Number(b);
                expect(compareValues(a, b)).toBe(comparison);
                for (const [op, expected] of [
                    ["lt", comparison < 0],
                    ["lte", comparison <= 0],
                    ["gt", comparison > 0],
                    ["gte", comparison >= 0],
                ] as const)
                    expect(evaluateOperator(op, [certain(a), certain(b)])).toEqual(certain(expected));
            }
        expect(compareValues(undefined, false)).toBeUndefined();
        expect(evaluateOperator("gt", [uncertain(), certain(false)])).toEqual(uncertain());
        expect(() => compareValues(false, 0)).toThrow("incompatible scalar types");
    });
    it("accepts source-preserving entity grants and an ordinary string user context", () => {
        const ir = definition();
        ir.policy = { objects: document(), actions: [{ actionType: "save", check: literal(true) }] };
        expect(validate(ir)).toEqual({ kind: "ok", value: undefined });
        expect(validateQueryDocument(ir, document(), { mode: "entity" })).toEqual([]);
    });
    it("rejects unknown bindings, unknown properties, incompatible conditions and renamed grants", () => {
        const ir = definition();
        for (const expression of [field("missing", "id"), field("p", "missing")]) {
            const d = document();
            if (d.select[0]?.kind === "sub") d.select[0].value.query.where = eq(expression, literal("x"));
            expect(validateQueryDocument(ir, d).length).toBeGreaterThan(0);
        }
        const d = document();
        if (d.select[0]?.kind === "sub")
            d.select[0].value.query.select = [selectField("title", field("p", "admins"))];
        expect(validateQueryDocument(ir, d, { mode: "entity" })).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ message: expect.stringContaining("preserve") }),
            ])
        );
        expect(
            validateQueryDocument(ir, {
                select: [selectCase({ branches: [{ condition: literal("yes"), select: [] }] })],
            }).length
        ).toBeGreaterThan(0);
    });
    it("checks CASE branch types and nested query window invariants", () => {
        const d = document();
        if (d.select[0]?.kind === "sub")
            d.select[0].value.query.page = { limit: -1, offset: 0, after: { values: [1], key: "id" } };
        expect(validateQueryDocument(definition(), d).length).toBeGreaterThanOrEqual(3);
        expect(
            validateQueryDocument(definition(), {
                select: [
                    selectField(
                        "label",
                        caseExpression({
                            branches: [{ condition: literal(true), result: literal("x") }],
                            else: literal(1),
                        })
                    ),
                ],
            }).length
        ).toBeGreaterThan(0);
    });
    it("checks policy action targets and bound parameter names", () => {
        const ir = definition();
        ir.policy = { objects: document(), actions: [{ actionType: "missing", check: literal(true) }] };
        expect(validate(ir).kind).toBe("err");
        ir.policy.actions = [
            {
                actionType: "save",
                check: literal(true),
                bind: [{ parameter: "missing", expression: literal("x") }],
            },
        ];
        expect(validate(ir).kind).toBe("err");
    });
});

describe("partial knowledge and partition identity", () => {
    it("types Temporal literals as dates and timestamps, so they compare with date and timestamp properties", () => {
        const ir = definition();
        ir.objectTypes[0]!.properties.push(
            property("due", Type.timestamp({})),
            property("start", Type.date({}))
        );
        const dated = (where: Parameters<typeof gt>[1], on: string) => {
            const d = document();
            if (d.select[0]?.kind === "sub") d.select[0].value.query.where = gt(field("p", on), where);
            return validateQueryDocument(ir, d);
        };
        expect(dated(literal(Temporal.Instant.from("2026-01-01T00:00:00Z")), "due")).toEqual([]);
        expect(dated(literal(Temporal.PlainDate.from("2026-01-01")), "start")).toEqual([]);
        // An ISO string is still text: it needs to be a Temporal value (a tagged literal in JSON).
        expect(dated(literal("2026-01-01T00:00:00Z"), "due").map((issue) => issue.message)).toContain(
            "Comparison operands have incompatible types."
        );
    });

    it("compares Temporal values symmetrically and orders extended/negative date years numerically", () => {
        const instant = Temporal.Instant.from("2026-10-28T00:00:00Z");
        expect(equalValues({}, instant)).toBe(false);
        expect(equalValues(instant, {})).toBe(false);
        expect(equalValues(new Map([["a", 1]]), new Map([["a", 2]]))).toBe(false);
        expect(
            compareValues(Temporal.PlainDate.from("-000001-01-01"), Temporal.PlainDate.from("-000002-01-01"))
        ).toBeGreaterThan(0);
        expect(
            compareValues(Temporal.PlainDate.from("+010000-01-01"), Temporal.PlainDate.from("9999-01-01"))
        ).toBeGreaterThan(0);
    });
    it("distinguishes known nullish values from uncertainty and lifts boolean logic", () => {
        const u = uncertain();
        expect(evaluateOperator("and", [certain(false), u])).toEqual(certain(false));
        expect(evaluateOperator("and", [certain(true), u])).toEqual(u);
        expect(evaluateOperator("or", [certain(true), u])).toEqual(certain(true));
        expect(evaluateOperator("not", [u])).toEqual(u);
        expect(evaluateOperator("eq", [certain(undefined), certain(undefined)])).toEqual(certain(true));
        expect(evaluateOperator("eq", [certain(undefined), certain(null)])).toEqual(certain(false));
        expect(() => evaluateOperator("add", [certain("1"), certain(2)])).toThrow(/numbers/);
    });
    it("uses the account, independent of permissions, with disjoint anonymous and typed keys", () => {
        expect(replicaOwner({ user: "a", role: "admin" })).toBe("a");
        expect(replicaOwner({ user: "a", role: "viewer" })).toBe("a");
        const users = [undefined, "anonymous", "1", 1, "account:1", "context:[]", "hosted:1"];
        expect(new Set(users.map((user) => replicaOwner({ user }))).size).toBe(users.length);
        for (const user of [{}, false, "", 1.5, NaN, null])
            expect(() => replicaOwner({ user })).toThrow(/context.user/);
    });

    it("rejects legacy authority selectors and non-scalar accounts", () => {
        const ir = definition();
        Object.assign(ir.context!, { partition: [["tenant"]] });
        expect(validate(ir).kind).toBe("err");
        ir.context = { type: Type.struct({ fields: [property("user", Type.boolean({}))] }) };
        expect(validate(ir).kind).toBe("err");
    });
});
