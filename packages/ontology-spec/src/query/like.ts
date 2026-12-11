/**
 * LIKE patterns: `%` matches any run of characters, `_` matches one, and a backslash makes the
 * character after it literal (`\%`, `\_`, `\\`), as Postgres's default escape does. A trailing
 * backslash is a literal backslash. Characters are UTF-16 code units.
 */
export type LikeToken =
    | { readonly kind: "literal"; readonly char: string }
    | { readonly kind: "any" }
    | { readonly kind: "one" };

export function likeTokens(pattern: string): LikeToken[] {
    const tokens: LikeToken[] = [];
    for (let i = 0; i < pattern.length; i++) {
        const char = pattern[i]!;
        if (char === "\\" && i + 1 < pattern.length) tokens.push({ kind: "literal", char: pattern[++i]! });
        else if (char === "%") tokens.push({ kind: "any" });
        else if (char === "_") tokens.push({ kind: "one" });
        else tokens.push({ kind: "literal", char });
    }
    return tokens;
}

/**
 * A pattern's literal start, unescaped, and what follows it: nothing (the pattern is that exact
 * text), only `%` (a prefix), or anything else.
 */
export function likePrefix(pattern: string): {
    readonly prefix: string;
    readonly rest: "none" | "any" | "other";
} {
    const tokens = likeTokens(pattern);
    let prefix = "";
    let i = 0;
    for (; i < tokens.length; i++) {
        const token = tokens[i]!;
        if (token.kind !== "literal") break;
        prefix += token.char;
    }
    if (i === tokens.length) return { prefix, rest: "none" };
    return { prefix, rest: tokens.slice(i).every((token) => token.kind === "any") ? "any" : "other" };
}

/** `text` as a LIKE pattern that matches it literally: its `\`, `%` and `_` escaped. */
export const escapeLike = (text: string): string => text.replace(/[\\%_]/g, "\\$&");
