import {
    BackendError,
    readLimitExceeded,
    requestedRows,
    type ReadLimits,
} from "@party-stack/ontology-backend";
import { compileObjectSubset, type CompiledSubset } from "@party-stack/ontology-backend/subset";
import { Effect } from "effect";
import type { LiveQueryOptions } from "./liveQuery.js";
import type { ReplicaService } from "./service.js";
import type { Query } from "@party-stack/ontology-spec";

/** Require an exact physical input. Decline before opening demand if the
 * general executor must evaluate a residual or an unsupported ordering. */
export const exactInput = Effect.fnUntraced(function* (
    replica: Pick<ReplicaService, "ir" | "context">,
    query: Query
) {
    const { from, where, orderBy, page } = query;
    const type = from.source.objectType;
    if (!type || query.groupBy || from.source.related || from.source.ontology) return;
    const subset = { from: { binding: from.binding, source: { objectType: type } }, where, orderBy, page };
    return yield* compileObjectSubset(replica.ir, subset, replica.context).pipe(
        Effect.catch((error) =>
            error.kind === "NotImplemented" ? Effect.succeed(undefined) : Effect.fail(error)
        )
    );
});

export interface BoundedInput {
    readonly scan: CompiledSubset;
    readonly probe?: number;
    readonly check?: (count: number) => BackendError | undefined;
}
export function boundedInput(
    scan: CompiledSubset,
    pk: string,
    settings: LiveQueryOptions,
    limits?: ReadLimits
): BoundedInput {
    const { objectType, query } = scan;
    if (
        settings.readFrom === "local" ||
        !limits ||
        requestedRows(query, pk) !== Infinity ||
        limits.maxUnboundedRows >= Number.MAX_SAFE_INTEGER
    )
        return { scan };
    const budget = limits.maxUnboundedRows;
    return {
        scan: { objectType, query: { ...query, limit: budget + 1 } },
        probe: budget + 1,
        check: (count: number): BackendError | undefined =>
            count <= budget
                ? undefined
                : readLimitExceeded({
                      operation: "query",
                      subject: "This read of " + objectType,
                      budget,
                      limits,
                      reason: "Narrow the filter or request an explicit window.",
                  }),
    };
}
