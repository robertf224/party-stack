import { Type, compileCheck, type ActionParameterDef } from "@party-stack/ontology-spec";
import * as q from "@party-stack/ontology-spec/query/ir";
import { expect, it } from "vite-plus/test";
import { validateFoundryActionDraftCriteria } from "../adapter/foundryActionValidation.js";
import { fromFoundryCondition, portableParameters, toFoundryCondition } from "./submissionExpression.js";
import type { Condition, ConditionModification } from "@osdk/client.unstable";
import type { OntologyClient } from "@party-stack/foundry-client";

const parameters: ActionParameterDef[] = [
    { name: "start", id: "start-rid", displayName: "Start", type: Type.integer({}) },
    { name: "end", displayName: "End", type: Type.integer({}) },
    { name: "rate", displayName: "Rate", type: Type.double({}) },
    { name: "open", displayName: "Open", type: Type.boolean({}) },
    { name: "key", displayName: "Key", type: Type.string({}) },
    { name: "tags", displayName: "Tags", type: Type.list({ elementType: Type.string({}) }) },
    { name: "optional", displayName: "Optional", type: Type.optional({ type: Type.string({}) }) },
    { name: "defaulted", displayName: "Defaulted", type: Type.string({}), defaultValue: q.literal("x") },
];
const start = q.input("start");
const end = q.input("end");
const key = q.input("key");
const tags = q.input("tags");
const test = q.and(
    q.lt(start, end),
    q.lte(q.input("rate"), q.literal(1.25)),
    q.gte(q.length(tags), q.literal(2)),
    q.or(
        q.inArray(key, q.literal(["a", "b"])),
        q.and(q.contains(tags, key), q.not(q.eq(q.input("open"), q.literal(false))))
    )
);

it("emits native names and typed values and accepts the corresponding read and modification shapes", () => {
    const condition = toFoundryCondition(q.gte(start, q.literal(12)), parameters) satisfies Condition &
        ConditionModification;
    expect(condition).toEqual({
        type: "comparison",
        comparison: {
            left: { type: "parameterId", parameterId: "start" },
            operator: "GREATER_THAN_EQUALS",
            right: { type: "staticValue", staticValue: { type: "integer", integer: 12 } },
        },
    });
    for (const predicate of [
        test,
        q.gt(end, start),
        q.ne(key, q.literal("x")),
        q.inArray(key, tags),
        q.literal(true),
    ]) {
        expect(fromFoundryCondition(toFoundryCondition(predicate, parameters), parameters)).toEqual(
            predicate
        );
    }
});

it("preserves evaluation through both conversions including list membership and bounds", async () => {
    const condition = toFoundryCondition(test, parameters);
    const native = compileCheck({ test });
    const pulled = compileCheck({ test: fromFoundryCondition(condition, parameters) });
    const base = { start: 3, end: 4, rate: 1.25, key: "a", tags: ["z", "x"], open: false };
    for (const [change, expected] of [
        [{}, true],
        [{ start: 4 }, false],
        [{ start: 5 }, false],
        [{ rate: 1.26 }, false],
        [{ tags: ["a"] }, false],
        [{ key: "x" }, false],
        [{ key: "x", open: true }, true],
        [{ key: "y", open: true }, false],
    ] as const) {
        const values = { ...base, ...change };
        expect(native.passes(values)).toBe(expected);
        expect(pulled.passes(values)).toBe(expected);
        const result = await validateFoundryActionDraftCriteria({
            client: {} as OntologyClient,
            criteria: [{ condition, failureMessage: "invalid" }],
            parameters: values,
            userId: "user",
        });
        expect(result.certain).toBe(!expected);
    }
});

it("round-trips all supported static list types without coercing numbers", () => {
    for (const [name, values] of [
        ["start", [-2147483648, 2147483647]],
        ["open", [true, false]],
        ["rate", [0, 3.5]],
        ["key", ["1", "2"]],
    ] as const) {
        const predicate = q.inArray(q.input(name), q.literal(values));
        const rule = toFoundryCondition(predicate, parameters);
        expect(fromFoundryCondition(rule, parameters)).toEqual(predicate);
    }
    for (const statement of [q.literal(false), q.input("open")]) {
        const rule = toFoundryCondition(statement, parameters);
        const decoded = fromFoundryCondition(rule, parameters);
        expect(toFoundryCondition(decoded, parameters)).toEqual(rule);
        for (const open of [true, false]) {
            expect(compileCheck({ test: decoded }).passes({ open })).toBe(
                compileCheck({ test: statement }).passes({ open })
            );
        }
    }
});

it("rejects ambiguous types, omitted or synthetic values and nonportable behavior without partial lowering", () => {
    for (const predicate of [
        q.eq(q.input("optional"), key),
        q.eq(q.input("defaulted"), key),
        q.eq(q.input("missing"), key),
        q.eq(q.input("start-rid"), start),
        q.gt(start, q.input("rate")),
        q.eq(start, q.literal(3.7)),
        q.eq(start, q.literal(2147483648)),
        q.lt(key, q.literal("x")),
        q.eq(tags, tags),
        q.inArray(key, q.literal(["x", 2])),
        q.eq(q.length(key), q.literal(1)),
        q.matches(key, q.literal("secret")),
        q.gt(q.input("rate"), q.literal(Infinity)),
    ])
        expect(() => toFoundryCondition(q.or(test, predicate), parameters)).toThrow(
            "Unsupported Foundry submission condition."
        );
});

it("rejects an entire native rule if even a nested branch is redacted, hidden or uses a different type", () => {
    const condition: Condition = toFoundryCondition(test, parameters);
    for (const branch of [
        { type: "redacted", redacted: {} },
        {
            type: "comparison",
            comparison: {
                operator: "EQUALS",
                left: { type: "parameterId", parameterId: "start" },
                right: { type: "staticValue", staticValue: { type: "long", long: 4 } },
            },
        },
        {
            type: "comparison",
            comparison: {
                operator: "EQUALS",
                left: { type: "parameterId", parameterId: "hidden" },
                right: { type: "staticValue", staticValue: { type: "boolean", boolean: true } },
            },
        },
    ] satisfies Condition[]) {
        expect(() =>
            fromFoundryCondition({ type: "or", or: { conditions: [condition, branch] } }, parameters)
        ).toThrow("Unsupported Foundry submission condition.");
    }
});

it("requires public, required parameters with matching native identities and types", () => {
    const action = { name: "setDate", id: "action-rid", displayName: "Set date", parameters };
    const loaded = (values: Record<string, unknown> = {}) =>
        ({
            metadata: {
                apiName: "set-date",
                rid: "action-rid",
                parameters: { start: { id: "start", rid: "start-rid", type: { type: "integer" } } },
            },
            actionTypeLogic: {
                validation: {
                    parameterValidations: {
                        start: {
                            conditionalOverrides: [],
                            defaultValidation: {
                                display: { visibility: { type: "editable" } },
                                validation: {
                                    required: { type: "required" },
                                    allowedValues: { type: "range" },
                                },
                            },
                            ...values,
                        },
                    },
                },
            },
        }) as unknown as Parameters<typeof portableParameters>[1];
    expect(portableParameters(action, loaded())).toEqual([parameters[0]]);
    expect(() => portableParameters({ ...action, id: "other" }, loaded())).toThrow("do not belong");
    expect(portableParameters(action, loaded({ conditionalOverrides: [{}] }))).toEqual([]);
    for (const validation of [
        { required: { type: "optional" }, allowedValues: { type: "range" } },
        { required: { type: "required" }, allowedValues: { type: "redacted" } },
        { required: { type: "required" }, allowedValues: { type: "text" } },
    ]) {
        const data = loaded();
        Object.assign(data.actionTypeLogic.validation.parameterValidations.start!.defaultValidation, {
            validation,
        });
        expect(portableParameters(action, data)).toEqual([]);
    }
    for (const display of [
        { visibility: { type: "hidden" } },
        { visibility: { type: "editable" }, prefill: {} },
    ]) {
        expect(
            portableParameters(
                action,
                loaded({
                    defaultValidation: {
                        display,
                        validation: { required: { type: "required" }, allowedValues: { type: "range" } },
                    },
                })
            )
        ).toEqual([]);
    }
    for (const change of [{ id: "renamed" }, { rid: "stale" }, { type: { type: "long" } }]) {
        const data = loaded();
        Object.assign(data.metadata.parameters.start!, change);
        expect(portableParameters(action, data)).toEqual([]);
    }
});
