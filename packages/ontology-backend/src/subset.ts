import { QueryDocumentSchema } from "@party-stack/ontology-spec/effect";
import * as q from "@party-stack/ontology-spec/query/ir";
import { QuerySchema, fieldExpression, rebindFilter } from "@party-stack/ontology-storage";
import { Effect, Predicate as EffectPredicate, Schema } from "effect";
import { BackendError } from "./errors.js";
import { objectRead, queryExecutor } from "./query.js";
import type { OntologyIR, Expression } from "@party-stack/ontology-spec";
import type { ObjectSubset } from "@party-stack/ontology-spec/query/ir";
import type { Query } from "@party-stack/ontology-storage";

export interface CompiledSubset {
    readonly objectType: string;
    readonly query?: Query;
}
export { ObjectSubsetSchema } from "./subsetSchema.js";

/** Wrap a storage query as a source-bound subset. Storage filters are spec expressions
 * over the storage row binding, so only the binding name changes. */
export const objectSubset = (objectType: string, scan: Query = {}, binding = "row"): ObjectSubset => ({
    from: { source: { objectType }, binding },
    ...(scan.where ? { where: rebindFilter(scan.where, binding) } : {}),
    ...(scan.orderBy
        ? {
              orderBy: scan.orderBy.map((o) => ({
                  expression: rebindFilter(fieldExpression(o.field), binding),
                  direction: o.direction,
                  nulls: o.nulls,
              })),
          }
        : {}),
    ...(scan.limit !== undefined || scan.offset !== undefined || scan.after !== undefined
        ? {
              page: {
                  limit: scan.limit,
                  offset: scan.offset,
                  after: scan.after ? { values: [...scan.after.values], key: scan.after.key } : undefined,
              },
          }
        : {}),
});
/** Lower a source-bound spec subset at the engine/provider boundary, never at the public demand API. */
export const compileObjectSubset = Effect.fnUntraced(function* (
    ir: OntologyIR,
    subset: ObjectSubset,
    context?: Record<string, unknown>
): Effect.fn.Return<CompiledSubset, BackendError> {
    if (EffectPredicate.isObject(subset) && Object.hasOwn(subset, "select"))
        return yield* new BackendError({
            operation: "subset.compile",
            kind: "NotImplemented",
            retryable: false,
            message: "Query selections require query-result demand, which is not implemented yet.",
        });
    const document = yield* Schema.decodeUnknownEffect(QueryDocumentSchema)({
        select: [q.sub("objects", { ...subset, select: [] })],
    }).pipe(
        Effect.mapError(
            (cause) =>
                new BackendError({
                    operation: "subset.compile",
                    kind: "InvalidRequest",
                    retryable: false,
                    message: "Invalid object subset.",
                    cause,
                })
        )
    );
    const selection = document.select[0]!;
    if (selection.kind !== "sub")
        return yield* new BackendError({
            operation: "subset.compile",
            kind: "InvalidRequest",
            retryable: false,
            message: "Invalid object subset selection.",
        });
    const decoded = selection.value.query;
    if (!decoded.from.source.objectType || decoded.from.source.related)
        return yield* new BackendError({
            operation: "subset.compile",
            kind: "InvalidRequest",
            retryable: false,
            message: "An object subset requires an explicit object type.",
        });
    subset = {
        ...decoded,
        from: {
            ...decoded.from,
            source: { ontology: decoded.from.source.ontology, objectType: decoded.from.source.objectType },
        },
    };
    const unsupported = () =>
        new BackendError({
            operation: "subset.compile",
            kind: "NotImplemented",
            retryable: false,
            message:
                "This subset requires query-result demand; only exact object predicates and field ordering can be demanded directly.",
        });
    const issues = yield* Effect.try({
        try: () => q.validateQueryDocument(ir, document),
        catch: (cause) =>
            new BackendError({
                operation: "subset.compile",
                kind: "InvalidConfiguration",
                retryable: false,
                message: "Invalid ontology query environment.",
                cause,
            }),
    });
    if (issues.length || subset.from.source.ontology)
        return yield* new BackendError({
            operation: "subset.compile",
            kind: "InvalidRequest",
            retryable: false,
            message: "Invalid object subset.",
            issues,
        });
    const reader = { ir, loadSubset: () => Effect.fail(unsupported()) };
    const executor = queryExecutor({ reader, context });
    let where;
    if (subset.where) {
        const lowered = yield* executor.lower(subset.where, subset.from, new Map());
        if (!lowered.exact) return yield* unsupported();
        where = lowered.where;
    }
    const orderBy = [];
    for (const order of subset.orderBy ?? []) {
        const e = order.expression;
        if (
            e.kind !== "getAt" ||
            e.value.source.kind !== "localReference" ||
            e.value.source.value.name !== subset.from.binding
        )
            return yield* unsupported();
        orderBy.push({
            field: { _tag: "Field" as const, path: e.value.path },
            direction: order.direction,
            nulls: order.nulls,
        });
    }
    const query = yield* Schema.decodeUnknownEffect(QuerySchema)({
        where,
        ...(orderBy.length ? { orderBy } : {}),
        ...subset.page,
    }).pipe(
        Effect.mapError(
            (cause) =>
                new BackendError({
                    operation: "subset.compile",
                    kind: "InvalidRequest",
                    retryable: false,
                    message: "Invalid subset window or operands.",
                    cause,
                })
        )
    );
    return {
        objectType: subset.from.source.objectType,
        ...(Object.values(query).some((value) => value !== undefined) ? { query } : {}),
    };
});

/** Plan entity delivery once at acquisition or view replacement. A projected
 * or grouped result cannot establish whole-object coverage. A committed
 * backend supplies no system binding, so it cannot accept inspection roots. */
export const compileSubscription = Effect.fnUntraced(function* (
    ir: OntologyIR,
    document: import("@party-stack/ontology-spec").QueryDocument,
    context?: Record<string, unknown>,
    system?: OntologyIR
) {
    const reject = (message: string) =>
        new BackendError({
            operation: "subscribe",
            kind: "InvalidRequest",
            retryable: false,
            message,
        });
    const subsets: CompiledSubset[] = [];
    const inspection: CompiledSubset[] = [];
    const names = new Set<string>();
    if (document.inputs?.length) return yield* reject("Subscription inputs must be bound before delivery.");
    for (const root of document.select) {
        if (root.kind !== "sub" || names.has(root.value.name))
            return yield* reject("A subscription requires distinct named object roots.");
        names.add(root.value.name);
        const { query } = root.value;
        const { ontology, ...source } = query.from.source;
        const inspect = ontology === "system";
        if (ontology !== undefined && (!inspect || !system))
            return yield* reject("Unavailable subscription binding.");
        const read = objectRead({
            select: [
                {
                    ...root,
                    value: { ...root.value, query: { ...query, from: { ...query.from, source } } },
                },
            ],
        });
        if (!read || read.select)
            return yield* reject("Entity subscriptions require full objects at each root.");
        const compiled = yield* compileObjectSubset(
            inspect ? system! : ir,
            read.subset,
            inspect ? undefined : context
        );
        (inspect ? inspection : subsets).push(compiled);
    }
    return { subsets, ...(inspection.length ? { system: inspection } : {}) };
});

export { resolveSubsetSnapshot, coversSubset } from "./fulfillment.js";
