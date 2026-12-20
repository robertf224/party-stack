import type { Cursor } from "@party-stack/ontology-storage";

/** What the replica can prove about the result at this revision. A full
 * page is complete even when there may be another page. A shorter page
 * is complete only when its end is known. This says nothing about age. */
export type QueryProgress =
    | { readonly completeness: "local" }
    | { readonly completeness: "prefix"; readonly prefixLength: number }
    | { readonly completeness: "complete" };

export const local: QueryProgress = { completeness: "local" };
export const complete: QueryProgress = { completeness: "complete" };
export const sameProgress = (left: QueryProgress | undefined, right: QueryProgress) =>
    left?.completeness === right.completeness &&
    (left.completeness !== "prefix" ||
        right.completeness !== "prefix" ||
        left.prefixLength === right.prefixLength);

export const satisfies = (progress: QueryProgress, waitFor: QueryProgress["completeness"]) =>
    waitFor === "local" ||
    progress.completeness === "complete" ||
    (waitFor === "prefix" && progress.completeness === "prefix");

export type Evidence = "local" | "complete" | Cursor;

/** The verified boundary is in source order. Use the rank of the currently
 * visible rows, including predictions, to avoid claiming an unobserved tail
 * after a local delete or sort edit. */
export function progress(
    evidence: Evidence,
    limit: number | undefined,
    through: (cursor: Cursor) => number
): QueryProgress {
    if (limit === 0 || evidence === "complete") return complete;
    if (evidence === "local") return local;
    const prefixLength = through(evidence);
    if (limit !== undefined && prefixLength >= limit) return complete;
    return prefixLength ? { completeness: "prefix", prefixLength } : local;
}
