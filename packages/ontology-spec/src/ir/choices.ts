import { Expression as E } from "./generated/builders.js";
import { ImageMediaTypeOptions } from "./generated/constants.js";
import type {
    Check,
    AttachmentTypeDef,
    StringSuggestion,
    StringTypeDef,
    TypeDef,
} from "./generated/types.js";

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
    if ((type.kind === "string" || type.kind === "attachment") && "constraint" in type.value)
        throw new TypeError(
            "Migrate the retired " + type.kind + " constraint to checks before loading this definition."
        );
    // A handle contains no trusted facts about the file. Check those
    // against provider metadata at the staging/commit boundary instead.
    if (type.kind === "attachment") return;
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

/** Canonical predicate used by image(), imports and generated handle types. */
export function mediaTypeCheck(values: readonly string[] = ImageMediaTypeOptions.map((o) => o.value)): Check {
    return {
        test: E.in({
            left: E.metadata({ expression: E.inputReference("value"), field: "type" }),
            right: E.literal({ value: [...values] }),
        }),
    };
}

export function attachmentMediaTypes(target: AttachmentTypeDef) {
    for (const { test } of target.checks ?? []) {
        if (test.kind !== "in") continue;
        const { left, right } = test.value;
        if (left.kind !== "metadata" || left.value.field !== "type" || right.kind !== "literal") continue;
        const values: unknown = right.value.value;
        if (Array.isArray(values) && values.length && values.every((v): v is string => typeof v === "string"))
            return values;
    }
}

/** Recover only simple bounds to stop an unknown-length upload early.
 * The full predicate is evaluated against the measured size at EOF. */
export function attachmentSizeBounds(target: AttachmentTypeDef) {
    let min = 0,
        max = Infinity;
    for (const { test } of target.checks ?? []) {
        if (test.kind !== "gte" && test.kind !== "lte" && test.kind !== "lt" && test.kind !== "gt") continue;
        const { left, right } = test.value;
        if (left.kind !== "metadata" || left.value.field !== "size" || right.kind !== "literal") continue;
        const n = right.value.value;
        if (typeof n !== "number") continue;
        if (test.kind === "gte" || test.kind === "gt")
            min = Math.max(min, test.kind === "gt" ? Math.floor(n) + 1 : n);
        else max = Math.min(max, test.kind === "lt" ? Math.ceil(n) - 1 : n);
    }
    return { min, max };
}
