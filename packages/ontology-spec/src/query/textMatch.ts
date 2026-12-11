import type { TextMatchMode } from "../ir/generated/types.js";

export const textMatchModes = ["all", "any", "phrase", "phrasePrefix"] as const;
export const isTextMatchMode = (value: unknown): value is TextMatchMode =>
    textMatchModes.some((mode) => mode === value);

/** Words contain Unicode letters, marks and numbers; internal dots and underscores join words. */
const words = (text: string) =>
    text.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*(?:[._]+[\p{L}\p{N}][\p{L}\p{M}\p{N}]*)*/gu) ??
    [];

/** Portable, row-local full-text matching. Both operands use the same tokenizer. */
export function matchesText(value: unknown, query: unknown, mode: TextMatchMode = "all"): boolean {
    if (typeof value !== "string" || typeof query !== "string") return false;
    const terms = words(query);
    if (!terms.length) return false;
    const tokens = words(value);
    if (mode === "all" || mode === "any") {
        const present = new Set(tokens);
        return mode === "all"
            ? terms.every((term) => present.has(term))
            : terms.some((term) => present.has(term));
    }
    return tokens.some((_, start) =>
        terms.every((term, index) =>
            mode === "phrasePrefix" && index === terms.length - 1
                ? tokens[start + index]?.startsWith(term)
                : tokens[start + index] === term
        )
    );
}
