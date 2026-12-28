import {
    satisfiesQuery as satisfies,
    type LiveQueryBatch,
    type planIncremental,
} from "@party-stack/ontology-backend/query";
import { Effect, Stream } from "effect";
import { progress } from "./queryProgress.js";
import { queryRows } from "./queryRows.js";
import type { LiveQueryOptions } from "./liveQuery.js";
import type { ReplicaService } from "./service.js";
import type { BackendError } from "@party-stack/ontology-backend";

export function flatQuery(
    replica: ReplicaService,
    plan: Extract<Effect.Success<ReturnType<typeof planIncremental>>, { kind: "flat" }>,
    settings: LiveQueryOptions
) {
    const {
        state,
        name,
        limit,
        request: { scan, probe, check },
    } = plan;
    let initial = true;
    let started = false;
    return queryRows(replica, scan, settings, probe).pipe(
        Stream.mapEffect((batch) =>
            Effect.gen(function* (): Effect.fn.Return<LiveQueryBatch | undefined, BackendError> {
                const first = initial;
                initial = false;
                const delta = first
                    ? state.start(batch.rows)
                    : batch.reset
                      ? state.replace(batch.rows)
                      : state.update(batch.rows, batch.removed);
                const error = check?.(state.size);
                if (error) return yield* error;
                const evidence = progress(batch.evidence, limit, state.through);
                if (!started && settings.waitFor && !satisfies(evidence, settings.waitFor)) return;
                const reset = !started;
                started = true;
                const changed = reset || delta.rows.length > 0 || delta.removed.length > 0;
                return {
                    ...evidence,
                    reset,
                    revision: batch.revision,
                    roots: changed
                        ? {
                              [name]: {
                                  kind: "rows",
                                  ...(!first && reset ? state.snapshot() : delta),
                              },
                          }
                        : {},
                };
            })
        ),
        Stream.filter((batch): batch is LiveQueryBatch => batch !== undefined)
    );
}
