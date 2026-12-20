import {
    BackendError,
    readLimitExceeded,
    requestedRows,
    type ReadLimits,
} from "@party-stack/ontology-backend";
import { compileObjectSubset } from "@party-stack/ontology-backend/subset";
import { validateQueryDocument } from "@party-stack/ontology-spec/query/ir";
import { field } from "@party-stack/ontology-storage";
import { orderedChanges, readField } from "@party-stack/ontology-storage/query";
import { Effect, Stream } from "effect";
import { progress, satisfies } from "./queryProgress.js";
import { queryRows } from "./queryRows.js";
import type { LiveQueryOptions } from "./liveQuery.js";
import type { LiveQueryBatch } from "./queryChanges.js";
import type { ReplicaService } from "./service.js";
import type { QueryDocument } from "@party-stack/ontology-spec";
import type { Row } from "@party-stack/ontology-storage";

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
    if (
        document.select.length !== 1 ||
        item?.kind !== "sub" ||
        item.value.cardinality !== "many" ||
        document.inputs?.length ||
        settings.inputs
    )
        return;
    const { from, where, orderBy, page, select, groupBy } = item.value.query;
    const type = from.source.objectType;
    if (!type || groupBy || from.source.related || from.source.ontology) return;
    const fields: Array<{ name: string; get: (v: Value) => unknown }> = [];
    for (const part of select) {
        if (part.kind !== "field") return;
        const { name, expression: e } = part.value;
        if (e.kind === "localReference" && e.value.name === from.binding)
            fields.push({ name, get: (v) => v });
        else if (
            e.kind === "getAt" &&
            e.value.source.kind === "localReference" &&
            e.value.source.value.name === from.binding
        ) {
            const path = field(...e.value.path);
            fields.push({ name, get: (v) => readField(v, path) });
        } else return;
    }
    const issues = validateQueryDocument(replica.ir, document);
    if (issues.length)
        return yield* new BackendError({
            operation: "query",
            kind: "InvalidRequest",
            retryable: false,
            message: "Invalid query definition.",
            issues,
        });
    const subset = { from: { binding: from.binding, source: { objectType: type } }, where, orderBy, page };
    const compiled = yield* compileObjectSubset(replica.ir, subset, replica.context).pipe(
        Effect.catch((error) =>
            error.kind === "NotImplemented" ? Effect.succeed(undefined) : Effect.fail(error)
        )
    );
    if (!compiled) return;
    const local = settings.readFrom === "local";
    const pk = replica.ir.objectTypes.find((t) => t.name === type)!.primaryKey;
    const cap =
        !local &&
        limits &&
        requestedRows(compiled.query, pk) === Infinity &&
        limits.maxUnboundedRows < Number.MAX_SAFE_INTEGER
            ? limits.maxUnboundedRows
            : undefined;
    const query = cap === undefined ? compiled.query : { ...compiled.query, limit: cap + 1 };
    const state = orderedChanges(query ?? {}, (row: Row<Value>) => {
        const projected: Value = Object.create(null);
        for (const { name, get } of fields) projected[name] = get(row.value);
        return projected;
    });
    let initial = true;
    let started = false;
    return queryRows(
        replica,
        { objectType: type, query },
        settings,
        cap === undefined ? undefined : cap + 1
    ).pipe(
        Stream.mapEffect((batch) =>
            Effect.gen(function* (): Effect.fn.Return<LiveQueryBatch | undefined, BackendError> {
                const first = initial;
                initial = false;
                const delta = first
                    ? state.start(batch.rows)
                    : batch.reset
                      ? state.replace(batch.rows)
                      : state.update(batch.rows, batch.removed);
                if (cap !== undefined) {
                    if (state.size > cap)
                        return yield* readLimitExceeded({
                            operation: "query",
                            subject: "This read of " + type,
                            budget: cap,
                            limits: limits!,
                            reason: "Narrow the filter or request an explicit window.",
                        });
                }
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
