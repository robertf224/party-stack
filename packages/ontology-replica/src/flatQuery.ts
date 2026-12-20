import { BackendError, type ReadLimits } from "@party-stack/ontology-backend";
import { satisfiesQuery as satisfies } from "@party-stack/ontology-backend/query";
import { validateQueryDocument } from "@party-stack/ontology-spec/query/ir";
import { orderedChanges } from "@party-stack/ontology-storage/query";
import { Effect, Stream } from "effect";
import { exactInput, boundedInput, prepareInputs } from "./inputPlan.js";
import { projectFields } from "./projection.js";
import { progress } from "./queryProgress.js";
import { queryRows } from "./queryRows.js";
import type { LiveQueryOptions } from "./liveQuery.js";
import type { ReplicaService } from "./service.js";
import type { LiveQueryBatch } from "@party-stack/ontology-backend/query";
import type { QueryDocument } from "@party-stack/ontology-spec";

type Value = Record<string, unknown>;

/** The same object scan that supplies coverage can drive a projection directly.
 * Only accept paths whose semantics are identical to the general executor.
 * Declining happens before acquiring demand, and never hides a read error. */
export const flatQuery = Effect.fnUntraced(function* (
    replica: ReplicaService,
    document: QueryDocument,
    settings: LiveQueryOptions,
    limits?: ReadLimits
) {
    const item = document.select[0];
    if (document.select.length !== 1 || item?.kind !== "sub" || item.value.cardinality !== "many") return;
    const { from, select } = item.value.query;
    const project = projectFields(select, from.binding);
    if (!project) return;
    const issues = validateQueryDocument(replica.ir, document);
    if (issues.length)
        return yield* new BackendError({
            operation: "query",
            kind: "InvalidRequest",
            retryable: false,
            message: "Invalid query definition.",
            issues,
        });
    const compiled = yield* exactInput(yield* prepareInputs(replica, document, settings), item.value.query);
    if (!compiled) return;
    const pk = replica.ir.objectTypes.find((t) => t.name === compiled.objectType)!.primaryKey;
    const { scan, probe, check } = boundedInput(compiled, pk, settings, limits);
    const state = orderedChanges<Value, Value>(scan.query ?? {}, (row, previous) =>
        project(row.value, previous)
    );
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
                const evidence = progress(batch.evidence, compiled.query?.limit, state.through);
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
                              [item.value.name]: {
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
});
