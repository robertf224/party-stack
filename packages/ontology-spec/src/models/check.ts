// No Effect imports: the IR validator uses this, and the package's runtime entry points stay
// independent of Effect.
import type { FunctionDef } from "../ir/generated/types.js";
import type { ValidationIssue } from "../utils/validation.js";

/** Issues with a function that claims the `model` contract but doesn't follow it. */
export function checkModelFunction(fn: FunctionDef): ValidationIssue[] {
    if (fn.contract !== "model") return [];
    const issues: ValidationIssue[] = [];
    const parameterKind = (name: string) => fn.parameters.find((candidate) => candidate.name === name)?.type;
    const messages = parameterKind("messages");
    if (messages?.kind !== "list")
        issues.push({
            message: "A model function needs a list parameter named messages.",
            path: ["parameters"],
        });
    const output = parameterKind("output");
    if (output?.kind !== "optional" || output.value.type.kind !== "unknown")
        issues.push({
            message: "A model function needs an optional unknown parameter named output.",
            path: ["parameters"],
        });
    if (fn.returnTypeArgument !== "output")
        issues.push({
            message: "A model function takes its return type from output.",
            path: ["returnTypeArgument"],
        });
    if (fn.returnType.kind !== "string")
        issues.push({ message: "A model function returns text by default.", path: ["returnType"] });
    return issues;
}
