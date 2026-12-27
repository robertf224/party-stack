import { objectRead } from "@party-stack/ontology-backend/query";
import { planScheduledRead as planRead } from "@party-stack/ontology-backend/query";
import {
    compileQuery,
    type AnyTypedQuery,
    type QueryResult,
    type TypedQuery,
} from "@party-stack/ontology-spec/query";
import { and, inArray, field, literal } from "@party-stack/ontology-spec/query/ir";
import { Effect } from "effect";
import type { AutomationHandle, AutomationQuery } from "./types.js";
import type { OntologyBackendService } from "@party-stack/ontology-backend";
import type { OwnedBackendService } from "@party-stack/ontology-backend/owned";
import type { Expression, QueryDocument } from "@party-stack/ontology-spec";

interface KeyPlan<Row> {
    field: string;
    read: (keys: readonly string[]) => AutomationQuery<Row>["read"];
    observe: (
        invalidate: (keys?: readonly string[]) => AutomationHandle["invalidate"]
    ) => ReturnType<AutomationQuery<Row>["observe"]>;
}
const keyed = Symbol("keyed query");
interface Source<Row> extends AutomationQuery<Row> {
    [keyed]?: KeyPlan<Row>;
}
export function keyPlan<Row>(source: Source<Row>, property: unknown) {
    const plan = source[keyed];
    return plan && plan.field === property ? plan : undefined;
}

// Only deterministic filters of this one row can be evaluated on changed
// primary keys. In particular an EXISTS of the same type still needs a rescan.
function independent(expr: Expression, binding: string): boolean {
    switch (expr.kind) {
        case "literal":
            return true;
        case "getAt":
            return expr.value.source.kind === "localReference" && expr.value.source.value.name === binding;
        case "not":
            return independent(expr.value.expression, binding);
        case "and":
        case "or":
            return expr.value.expressions.every((e) => independent(e, binding));
        case "eq":
        case "ne":
        case "lt":
        case "lte":
        case "gt":
        case "gte":
        case "like":
        case "ilike":
        case "contains":
        case "in":
            return independent(expr.value.left, binding) && independent(expr.value.right, binding);
        default:
            return false;
    }
}
function keyedPlan<Row>(
    backend: OwnedBackendService,
    document: QueryDocument,
    read: (query: QueryDocument) => AutomationQuery<Row>["read"]
): KeyPlan<Row> | undefined {
    const root = document.select[0];
    const leaf = objectRead(document);
    if (!leaf || root?.kind !== "sub" || document.inputs?.length || backend.storage.ir.policy) return;
    const query = root.value.query;
    const { from, where, orderBy, page, accuracy } = query;
    if (page || orderBy?.length || accuracy === "approximate" || (where && !independent(where, from.binding)))
        return;
    const type = backend.storage.ir.objectTypes.find((t) => t.name === from.source.objectType);
    if (!type || type.properties.find((p) => p.name === type.primaryKey)?.type.kind !== "string") return;
    const alias = query.select[leaf.select?.indexOf(type.primaryKey) ?? -1];
    const key = leaf.select ? (alias?.kind === "field" ? alias.value.name : undefined) : type.primaryKey;
    if (!key) return;
    return {
        field: key,
        observe: (invalidate) =>
            backend.storage.invalidateOnWrite(document, (keys) =>
                invalidate(keys?.every((item) => typeof item === "string") ? keys : undefined)
            ),
        read: (keys) => {
            if (!keys.length) return Effect.succeed({ rows: [] });
            const subset = inArray(field(from.binding, type.primaryKey), literal([...keys]));
            return read({
                select: [
                    {
                        kind: "sub",
                        value: {
                            ...root.value,
                            query: { ...query, where: where ? and(subset, where) : subset },
                        },
                    },
                ],
            });
        },
    };
}

/** Compile once for both execution and write dependency tracking. */
export function ownedQuery<Row>(backend: OwnedBackendService, query: TypedQuery<Row[]>): AutomationQuery<Row>;
export function ownedQuery<Q extends AnyTypedQuery | Record<string, AnyTypedQuery>, Row>(
    backend: OwnedBackendService,
    query: Q,
    select: (result: QueryResult<Q>) => readonly Row[]
): AutomationQuery<Row>;
export function ownedQuery<Q extends AnyTypedQuery | Record<string, AnyTypedQuery>, Row>(
    backend: OwnedBackendService,
    query: Q,
    select?: (result: QueryResult<Q>) => readonly Row[]
): AutomationQuery<Row> {
    const { document, unwrap } = compileQuery(query, { ir: backend.storage.ir });
    return ownedDocument(
        backend,
        backend,
        document,
        (result) => {
            const value = unwrap(result);
            return select ? select(value as QueryResult<Q>) : (value as Row[]);
        },
        !select
    );
}

export function ownedDocument<Row>(
    owner: OwnedBackendService,
    backend: OntologyBackendService,
    document: QueryDocument,
    project: (value: Record<string, unknown>) => readonly Row[],
    targetedReads: boolean
): AutomationQuery<Row> {
    const { read, watch, targeted } = planRead(backend, owner.storage.ir, document, project);
    const source: Source<Row> = {
        read,
        observe: (invalidate) => owner.storage.invalidateOnWrite(watch ?? document, () => invalidate),
        [keyed]: !targetedReads || !targeted ? undefined : keyedPlan(owner, document, targeted),
    };
    return source;
}
