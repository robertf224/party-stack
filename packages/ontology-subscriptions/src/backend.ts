import { queryData } from "@party-stack/ontology-backend";
import { planQueryWatch, planScheduledRead as planRead } from "@party-stack/ontology-backend/query";
import { compileQuery, type TypedQuery } from "@party-stack/ontology-spec/query";
import { Effect, Stream } from "effect";
import type { ObservedQuery } from "./types.js";
import type { OntologyBackendService } from "@party-stack/ontology-backend";
import type { OntologyIR, QueryDocument } from "@party-stack/ontology-spec";

/** Observe a committed query on another authority. A watch can accelerate a
 * wake while the owner is running. The local alarm also reads periodically
 * so a silent disconnect or eviction cannot strand a new match forever.
 * Never dispatch from a partial update or a stale in-memory snapshot. */
export function backendQuery<Row>(
    backend: OntologyBackendService,
    ir: OntologyIR,
    query: TypedQuery<Row[]>,
    options: { readonly recheckMs: number }
): ObservedQuery<Row> {
    const { document, unwrap } = compileQuery(query, { ir });
    return backendDocument(backend, ir, document, (value) => unwrap(value) as Row[], options.recheckMs);
}

export function backendDocument<Row>(
    backend: OntologyBackendService,
    ir: OntologyIR,
    document: QueryDocument,
    project: (value: Record<string, unknown>) => readonly Row[],
    recheckMs: number
): ObservedQuery<Row> {
    const { read, watch, incremental } = planRead(
        (doc, options) => queryData(backend, doc, options),
        ir,
        document,
        project
    );
    return {
        read,
        recheckMs,
        observe: (invalidate) =>
            Effect.gen(function* () {
                if (!watch) return;
                const register = planQueryWatch(ir, watch, backend);
                // Do not materialize a complete unfiltered object type just for signals.
                const native = register || !incremental ? undefined : backend.liveQuery?.(watch);
                const hints = register
                    ? // A new subscription may have missed a change before it
                      // started buffering. Invalidate again after acquisition.
                      Stream.unwrap(register.pipe(Effect.tap(() => invalidate)))
                    : native?.pipe(
                          Stream.filter((batch) => batch.reset || Object.keys(batch.roots).length > 0),
                          Stream.as(undefined)
                      );
                if (!hints) return;
                const listen = Stream.runForEach(hints, () => invalidate).pipe(
                    Effect.scoped,
                    Effect.match({
                        onFailure: (error) => !("retryable" in error) || error.retryable,
                        onSuccess: () => true,
                    })
                );
                yield* Effect.forkScoped(
                    Effect.gen(function* () {
                        while (yield* listen) yield* Effect.sleep(Math.min(recheckMs, 30_000));
                    })
                );
            }),
    };
}
