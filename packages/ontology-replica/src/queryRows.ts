import { Context, Effect, Stream } from "effect";
import { replicaController } from "./internal.js";
import type { LiveQueryOptions } from "./liveQuery.js";
import type { Evidence } from "./queryProgress.js";
import type { ReplicaService } from "./service.js";
import type { ReplicaRowsBatch } from "./visible.js";
import type { BackendError } from "@party-stack/ontology-backend";
import type { CompiledSubset } from "@party-stack/ontology-backend/subset";

/** Tooling can attribute the physical scans of one running query without
 * opening a second reader. The disposer follows the actual scan lifetime,
 * including dependency changes in correlated queries. Local to this fiber. */
export const QueryDemandObserver = Context.Reference<((scan: CompiledSubset) => () => void) | undefined>(
    "@party-stack/ontology-replica/QueryDemandObserver",
    { defaultValue: () => undefined }
);

/** Acquire ordinary demand. Early readers can use the current local snapshot
 * while the same lease continues loading. A coverage-only write (including a
 * confirmed miss) wakes this stream even if there is no new visible revision. */
export function queryRows(
    replica: ReplicaService,
    scan: CompiledSubset,
    options: LiveQueryOptions,
    probe?: number
): Stream.Stream<ReplicaRowsBatch & { readonly evidence: Evidence }, BackendError> {
    const engine = replicaController(replica);
    const { objectType, query } = scan;
    if (options.readFrom === "local")
        return engine
            .observeRows(objectType, query, { checkpoint: options.checkpoint })
            .pipe(Stream.map((batch) => ({ ...batch, evidence: "local" as const })));
    return Stream.unwrap(
        Effect.gen(function* () {
            const readLimits =
                probe === undefined ? undefined : { maxOverfetchFactor: 1, maxUnboundedRows: probe };
            const early = options.waitFor === "local" || options.waitFor === "prefix";
            // We already have the physical scan. Avoid reconstructing and
            // recompiling it, or reading a second revision for a mirror. The
            // first local batch carries its own revision in the snapshot.
            yield* engine.demand(scan, readLimits, yield* QueryDemandObserver);
            const sync = engine.syncSubset(scan, {
                resultType: options.waitFor === "complete" ? "complete" : engine.defaultResultType,
            });
            if (!early) yield* sync;
            const rows = engine
                .observeRows(objectType, query, { evidence: true, checkpoint: options.checkpoint })
                .pipe(
                    Stream.mapEffect((batch) =>
                        Effect.map(engine.evidence(scan, batch.revision), (evidence) => ({
                            ...batch,
                            evidence,
                        }))
                    )
                );
            if (!early) return rows;
            const load = Stream.fromEffect(sync).pipe(Stream.drain);
            return Stream.merge(rows, load, { haltStrategy: "left" });
        })
    );
}
