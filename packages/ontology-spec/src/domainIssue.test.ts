import { expect, test, expectTypeOf } from "vitest";
import { eq } from "./query/typed.js";
import { domainIssue, schema as s, type ValidationIssue, type ActionErrorCode } from "./index.js";

const ontology = s.ontology({
    objectTypes: {},
    actionTypes: {
        reserve: s.actionType({
            parameters: { seat: s.string() },
            checks: [
                {
                    test: ({ seat }) => eq(seat, "window"),
                    code: "SeatUnavailable",
                    message: "Choose another seat.",
                },
                { test: ({ seat }) => eq(seat, "aisle"), code: "MissingSeat" },
                { test: ({ seat }) => eq(seat, "aisle") },
            ],
        }),
        retry: s.actionType({ parameters: {} }),
        uncoded: s.actionType({
            parameters: { seat: s.string() },
            checks: [{ test: ({ seat }) => eq(seat, "aisle") }],
        }),
    },
});
const issue: ValidationIssue = {
    category: "custom",
    source: "submission",
    code: "SeatUnavailable",
    message: "Choose another seat.",
};
test("narrow only declared action rejections, regardless of new or unrelated provider codes", () => {
    if (!domainIssue(ontology, "reserve", issue)) throw new Error("Expected a declared rejection");
    const code: "SeatUnavailable" | "MissingSeat" = issue.code;
    expect(code).toBe("SeatUnavailable");
    expectTypeOf<ActionErrorCode<typeof ontology.Type, "reserve">>().toEqualTypeOf<
        "SeatUnavailable" | "MissingSeat"
    >();
    expectTypeOf<ActionErrorCode<typeof ontology.Type, "retry">>().toBeNever();
    expectTypeOf<ActionErrorCode<typeof ontology.Type, "uncoded">>().toBeNever();
    expect(domainIssue(ontology, "reserve", { ...issue, code: "UnknownProviderError" })).toBe(false);
    expect(domainIssue(ontology, "retry", issue)).toBe(false);
    expect(domainIssue(ontology, "reserve", { ...issue, category: "input" })).toBe(false);
    expect(domainIssue(ontology, "reserve", { ...issue, source: "parameter" })).toBe(false);
});
