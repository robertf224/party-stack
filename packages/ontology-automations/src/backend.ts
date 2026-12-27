import { planQueryWatch } from "@party-stack/ontology-backend/query";
import { compileQuery, type TypedQuery } from "@party-stack/ontology-spec/query";
import { Effect, Stream } from "effect";
import type { AutomationQuery } from "./types.js";
import type { OntologyBackendService } from "@party-stack/ontology-backend";
import type { OntologyIR } from "@party-stack/ontology-spec";

/** Observe a committed query on another authority. A watch can accelerate a
 * wake while the owner is running. The local alarm also reads periodically
 * so a silent disconnect or eviction cannot strand a new match forever.
 * Never dispatch from a partial update or a stale in-memory snapshot. */
export function backendQuery<Row>(
    backend: OntologyBackendService,
    ir: OntologyIR,
    query: TypedQuery<Row[]>,
    options: { readonly recheckMs: number }
): AutomationQuery<Row> {
    const { document, unwrap } = compileQuery(query, { ir });
    return {
        read: backend.query(document).pipe(Effect.map((value) => unwrap(value) as Row[])),
        recheckMs: options.recheckMs,
        observe: (invalidate) =>
            Effect.gen(function* () {
                const register = planQueryWatch(ir, document, backend);
                const native = register ? undefined : backend.liveQuery?.(document);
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
                        while (yield* listen) yield* Effect.sleep(Math.min(options.recheckMs, 30_000));
                    })
                );
            }),
    };
}
