import { analyzeRecord, compileRecord, recordExpression } from "./records.js";
import type { Check, FieldDef, OntologyIR } from "./ir/generated/types.js";
import type { ValidationIssue } from "./utils/validation.js";

const condition = (check: Check) => recordExpression({ valid: check.test });

export function validateChecks(
    ir: OntologyIR,
    fields: readonly FieldDef[],
    checks: readonly Check[] | undefined,
    path: (number | string)[]
): ValidationIssue[] {
    if (!checks?.length) return [];
    const codes = new Set<string>();
    const issues: ValidationIssue[] = [];
    for (const [index, check] of checks.entries()) {
        const at = [...path, "checks", index];
        if (check.code !== undefined) {
            if (!check.code.trim() || codes.has(check.code))
                issues.push({ message: "Check codes must be unique and non-empty.", path: [...at, "code"] });
            codes.add(check.code);
        }
        try {
            const expression = condition(check);
            compileRecord(expression);
            const { issues: errors, types } = analyzeRecord(ir, fields, expression);
            for (const { message } of errors) issues.push({ message, path: [...at, "test"] });
            if (!errors.length && types.get("valid")?.kind !== "boolean")
                issues.push({ message: "A check must return a boolean.", path: [...at, "test"] });
        } catch {
            issues.push({
                message: "Checks require deterministic expressions over their declared inputs.",
                path: [...at, "test"],
            });
        }
    }
    return issues;
}

/** Keep diagnostics independent of the value (including cast failures).
 * Do not evaluate a cross-field predicate against an incomplete form. */
export function compileCheck(check: Check) {
    const read = compileRecord(condition(check));
    const passes = (inputs: Record<string, unknown>) => {
        try {
            return read(inputs).valid === true;
        } catch {
            return false;
        }
    };
    return { inputs: read.inputs, passes };
}
export function compileSubmission(checks: readonly Check[]) {
    const rules = checks.map((check) => ({ ...compileCheck(check), check }));
    return (parameters: Record<string, unknown>, known?: readonly string[]): ValidationIssue[] => {
        const issues: ValidationIssue[] = [];
        for (const { inputs, passes, check } of rules) {
            if (known && [...inputs].some((k) => parameters[k] === undefined && !known.includes(k))) continue;
            if (!passes(parameters))
                issues.push({
                    category: "custom",
                    source: "submission",
                    message: check.message ?? "The action parameters do not satisfy a submission check.",
                    messageSource: check.message ? "configured" : "standard",
                    ...(check.code !== undefined && { code: check.code }),
                    ...(check.path && { path: check.path }),
                });
        }
        return issues;
    };
}
/** A projected signature cannot describe a predicate that reads a private parameter. */
export function visibleChecks(checks: readonly Check[], names: ReadonlySet<string>): Check[] {
    return checks.filter(
        (check) =>
            (!check.path?.length || names.has(check.path[0]!)) &&
            [...compileCheck(check).inputs].every((input) => names.has(input))
    );
}
