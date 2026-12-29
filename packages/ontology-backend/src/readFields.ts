import { filterField } from "@party-stack/ontology-storage";

/** Top-level columns read by lowered storage expressions, including
 * aggregate predicates, time buckets and nested property paths. */
export function requiredFields(...expressions: readonly unknown[]): Set<string> {
    const result = new Set<string>();
    // Skip literals, even a literal which looks like a field expression.
    const visit = (value: unknown): void => {
        if (!value || typeof value !== "object") return;
        const read = filterField(value);
        if (read) {
            result.add(read.path[0]!);
            return;
        }
        if ("kind" in value && value.kind === "literal") return;
        Object.values(value).forEach((v) => (Array.isArray(v) ? v.forEach(visit) : visit(v)));
    };
    expressions.forEach(visit);
    return result;
}
