import { objectSubset, type CompiledSubset } from "@party-stack/ontology-backend/subset";
import { Effect, Stream } from "effect";
import { replicaController } from "./internal.js";
import type { LiveQueryOptions } from "./liveQuery.js";
import type { Evidence } from "./queryProgress.js";
import type { ReplicaService } from "./service.js";
import type { ReplicaRowsBatch } from "./visible.js";
import type { BackendError } from "@party-stack/ontology-backend";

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
            if (early) yield* engine.demand(scan, readLimits);
            else
                yield* replica.demand.acquire(objectSubset(objectType, query), {
                    readLimits,
                    resultType: options.waitFor === "complete" ? "complete" : undefined,
                });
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
            const load = Stream.fromEffect(engine.syncSubset(scan, { resultType: "cached" })).pipe(
                Stream.drain
            );
            return Stream.merge(rows, load, { haltStrategy: "left" });
        })
    );
}
