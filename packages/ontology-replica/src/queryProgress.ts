import {
    completeProgress as complete,
    localProgress as local,
    type QueryProgress,
} from "@party-stack/ontology-backend/query";
import type { Cursor } from "@party-stack/ontology-storage";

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
