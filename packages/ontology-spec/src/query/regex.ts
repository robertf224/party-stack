import { RE2JS } from "re2js";

// A pattern is part of the query, never supplied by each successive row.
// Bound compiled state as well as the size of each source.
const patterns = new Map<string, RE2JS>();
export function regex(source: unknown) {
    if (typeof source !== "string" || source.length > 4096)
        throw new TypeError("Expected a pattern up to 4096 characters.");
    let compiled = patterns.get(source);
    if (!compiled) {
        try {
            compiled = RE2JS.compile(source);
        } catch {
            throw new TypeError("Invalid regular expression. Expected a supported RE2 pattern.");
        }
        if (patterns.size >= 64) patterns.delete(patterns.keys().next().value!);
        patterns.set(source, compiled);
    }
    return compiled;
}
