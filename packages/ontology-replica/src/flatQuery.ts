import {
    BackendError,
    readLimitExceeded,
    requestedRows,
    type ReadLimits,
} from "@party-stack/ontology-backend";
import { compileObjectSubset } from "@party-stack/ontology-backend/subset";
import { equalValues, validateQueryDocument } from "@party-stack/ontology-spec/query/ir";
import { field } from "@party-stack/ontology-storage";
import { orderedChanges, readField } from "@party-stack/ontology-storage/query";
import { Effect, Stream } from "effect";
import { progress, satisfies } from "./queryProgress.js";
import { queryRows } from "./queryRows.js";
import type { LiveQueryOptions } from "./liveQuery.js";
import type { LiveQueryBatch } from "./queryChanges.js";
import type { ReplicaService } from "./service.js";
import type { Expression, QueryDocument } from "@party-stack/ontology-spec";

type Value = Record<string, unknown>;

type Read = (row: Value, previous?: unknown) => unknown;
/** Compile a struct once. Reuse unchanged subtrees when, for instance, a
 * card's title changes and its menu only reads the id and permissions. */
function struct(fields: readonly { name: string; get: Read }[]) {
    return (row: Value, previous?: unknown): Value => {
        const prior = previous as Value | undefined;
        let output: Value | undefined;
        for (const { name, get } of fields) {
            const before = prior?.[name];
            const next = get(row, before);
            if (prior && equalValues(before, next)) continue;
            output ??= Object.assign(Object.create(null), prior) as Value;
            output[name] = next;
        }
        return output ?? prior ?? Object.create(null);
    };
}
function projection(e: Expression, binding: string): Read | undefined {
    if (e.kind === "literal") return () => e.value.value;
    if (e.kind === "localReference" && e.value.name === binding) return (row) => row;
    if (
        e.kind === "getAt" &&
        e.value.source.kind === "localReference" &&
        e.value.source.value.name === binding
    ) {
        const path = field(...e.value.path);
        return (row) => readField(row, path);
    }
    if (e.kind === "struct") {
        const children: { name: string; get: Read }[] = [];
        for (const { name, value } of e.value.fields) {
            const get = projection(value, binding);
            if (!get) return;
            children.push({ name, get });
        }
        return struct(children);
    }
    return;
}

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
    const fields: { name: string; get: Read }[] = [];
    for (const part of select) {
        if (part.kind !== "field") return;
        const get = projection(part.value.expression, from.binding);
        if (!get) return;
        fields.push({ name: part.value.name, get });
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
    const project = struct(fields);
    const state = orderedChanges<Value, Value>(query ?? {}, (row, previous) => project(row.value, previous));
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
