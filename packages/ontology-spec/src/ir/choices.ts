import { Expression as E } from "./generated/builders.js";
import type { Check, StringSuggestion, StringTypeDef, TypeDef } from "./generated/types.js";

/** The vocabulary for closed sets is ordinary membership. Suggestions carry presentation only. */
export function membershipCheck(values: readonly (string | number)[]): Check {
    return { test: E.in({ left: E.inputReference("value"), right: E.literal({ value: [...values] }) }) };
}
export function stringChoices(options: readonly StringSuggestion[]): StringTypeDef {
    return {
        checks: [membershipCheck(options.map((o) => o.value))],
        suggestions: options.map((o) => ({ ...o })),
    };
}
export function patternCheck(pattern: string): Check {
    return { test: E.matches({ left: E.inputReference("value"), right: E.literal({ value: pattern }) }) };
}
export function valueChecks(type: TypeDef): Check[] | undefined {
    if (type.kind === "string" && "constraint" in type.value)
        throw new TypeError(
            "Migrate the retired string constraint to checks before loading this definition."
        );
    return "checks" in type.value ? type.value.checks : undefined;
}
/** Infer only positive membership of the value itself. Additional checks can
 * narrow the allowed values but cannot add members. Never infer from hints. */
export function allowedValues(type: TypeDef): (number | string)[] | undefined {
    if (type.kind !== "string" && type.kind !== "integer") return;
    for (const { test } of type.value.checks ?? []) {
        if (test.kind !== "in") continue;
        const { left, right } = test.value;
        if (left.kind !== "inputReference" || left.value.name !== "value" || right.kind !== "literal")
            continue;
        const values: unknown = right.value.value;
        if (
            Array.isArray(values) &&
            values.every((item): item is number | string =>
                type.kind === "string" ? typeof item === "string" : Number.isInteger(item)
            )
        )
            return [...new Set(values)];
    }
}
export function stringOptions(type: StringTypeDef): StringSuggestion[] | undefined {
    const values = allowedValues({ kind: "string", value: type });
    if (!values) return;
    const suggestions = new Map(type.suggestions?.map((s) => [s.value, s]));
    return values.map((v) => suggestions.get(String(v)) ?? { value: String(v) });
}
export function stringPattern(type: StringTypeDef): string | undefined {
    for (const { test } of type.checks ?? []) {
        if (test.kind !== "matches") continue;
        const { left, right } = test.value;
        if (
            left.kind === "inputReference" &&
            left.value.name === "value" &&
            right.kind === "literal" &&
            typeof right.value.value === "string"
        )
            return right.value.value;
    }
}
