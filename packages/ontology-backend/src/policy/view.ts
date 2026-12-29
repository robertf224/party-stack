import {
    resolveQuerySources,
    validatePolicy,
    selectedProperty,
    validateQueryDocument,
} from "@party-stack/ontology-spec/query/ir";
import { field as ref, eq, evaluateQuery, fieldValues } from "@party-stack/ontology-storage";
import { conjuncts } from "@party-stack/ontology-storage/query";
import { Effect } from "effect";
import { BackendError } from "../index.js";
import { queryExecutor } from "../query.js";
import { requiredFields } from "../readFields.js";
import { authorizationPlans, inheritedGrants } from "./planner.js";
import type { OwnedReadTransaction } from "../owned.js";
import type { QueryEntity, QueryReader } from "../query.js";
import type { OntologyIR, Query, QueryDocument, QuerySelection } from "@party-stack/ontology-spec";
import type { Query as Scan, Key, Row } from "@party-stack/ontology-storage";

export const denied = (operation: string) =>
    new BackendError({
        operation,
        kind: "Forbidden",
        message: "This operation is not permitted.",
        retryable: false,
        actionOutcome: "not-committed",
    });
const keyOf = (type: string, key: Key) => JSON.stringify([type, key]);

export function policyProperties(ir: OntologyIR) {
    const allowed = new Map<string, Set<string>>();
    const guaranteed = new Map<string, Set<string>>();
    const universal = new Map<string, Set<string>>();
    type Scope = ReadonlyMap<string, Set<string>>;
    function query(q: Query, parent: Scope, root = false) {
        if (q.from.source.ontology) return;
        const object = ir.objectTypes.find((t) => t.name === q.from.source.objectType);
        if (!object) return;
        const upper = allowed.get(object.name) ?? new Set<string>();
        // Publish before descending: another binding of this type must extend
        // the same set, rather than have its grants overwritten on return.
        allowed.set(object.name, upper);
        const scope = new Map([...parent, [q.from.binding, upper]]);
        const always = new Set([object.primaryKey]);
        upper.add(object.primaryKey);
        function selections(items: readonly QuerySelection[], conditional: boolean) {
            for (const item of items) {
                if (item.kind === "sub") query(item.value.query, scope);
                else if (item.kind === "selectCase") {
                    for (const branch of item.value.branches) selections(branch.select, true);
                    selections(item.value.else ?? [], true);
                } else {
                    const p = selectedProperty(item.value.expression);
                    if (p) {
                        scope.get(p.binding)?.add(p.property);
                        // An ancestor field selected inside a child query is
                        // conditional on that child having a matching row.
                        if (!conditional && p.binding === q.from.binding) always.add(p.property);
                    }
                }
            }
        }
        selections(q.select, false);
        // A field selected for every row survives the union with any other
        // grant. Conditional roots, child queries and bounded windows cannot
        // provide this proof, even when the projection itself is static.
        if (
            root &&
            !q.from.source.related &&
            !q.where &&
            !q.page &&
            !q.groupBy &&
            q.accuracy !== "approximate"
        )
            universal.set(object.name, new Set([...(universal.get(object.name) ?? []), ...always]));
        const existing = guaranteed.get(object.name);
        guaranteed.set(object.name, existing ? new Set([...existing].filter((p) => always.has(p))) : always);
    }
    function roots(items: readonly QuerySelection[], unconditional = false) {
        for (const item of items) {
            if (item.kind === "sub")
                query(item.value.query, new Map(), unconditional && item.value.cardinality === "many");
            else if (item.kind === "selectCase") {
                item.value.branches.forEach((b) => roots(b.select));
                roots(item.value.else ?? []);
            }
        }
    }
    if (ir.policy) roots(resolveQuerySources(ir, ir.policy.objects).select, true);
    for (const [type, fields] of universal) for (const field of fields) guaranteed.get(type)!.add(field);
    const unrestricted = (objectType: string) => {
        const all = universal.get(objectType);
        return all && all.size === allowed.get(objectType)?.size ? all : undefined;
    };
    return { allowed, guaranteed, universal, unrestricted };
}
function filterFields(query: Scan): Set<string> {
    const result = requiredFields(query.where);
    query.orderBy?.forEach((o) => result.add(o.field.path[0]!));
    return result;
}
export interface PolicyViewOptions {
    readonly additionalObjects?: QueryDocument;
    readonly inputs?: Record<string, unknown>;
    readonly inputDefinitions?: readonly import("@party-stack/ontology-spec").FieldDef[];
}

/** Bound to one authenticated context. Underlying reader is trusted and owns transaction lifetime. */
export function evaluatePolicyView(
    reader: QueryReader,
    context: Record<string, unknown>,
    options?: PolicyViewOptions,
    strategy: "rewrite" | "eager" = "rewrite"
) {
    const ir = reader.ir;
    const issues = validatePolicy(ir);
    if (issues.length)
        throw new BackendError({
            operation: "policy",
            kind: "InvalidConfiguration",
            message: "Invalid ontology policy.",
            retryable: false,
            issues,
        });
    if (!ir.policy)
        throw new BackendError({
            operation: "policy",
            kind: "InvalidConfiguration",
            message: "An explicit ontology policy is required.",
            retryable: false,
        });
    const documents = [
        ir.policy.objects,
        ...(options?.additionalObjects ? [options.additionalObjects] : []),
    ].map((document) => resolveQuerySources(ir, document));
    const properties = policyProperties(
        options?.additionalObjects
            ? {
                  ...ir,
                  policy: {
                      ...ir.policy,
                      objects: { select: [...ir.policy.objects.select, ...options.additionalObjects.select] },
                  },
              }
            : ir
    );
    const keys = new Map(ir.objectTypes.map((type) => [type.name, type.primaryKey]));
    const readable = new WeakMap<object, Set<string>>();
    const loadSubset = Effect.fn("Policy.loadSubset")(function* (objectType: string, query: Scan = {}) {
        const guaranteed = properties.guaranteed.get(objectType);
        if (!guaranteed || [...filterFields(query)].some((f) => !guaranteed.has(f)))
            return yield* denied("loadSubset");
        // Every field the union could grant is already available on
        // every row. Forward this scan once, preserving the caller's window.
        // Partial grants still need the general row-by-row union below.
        const all = properties.unrestricted(objectType);
        if (strategy === "rewrite" && all) {
            const rows = yield* reader.loadSubset(objectType, query);
            return rows.map(({ key, value }) => {
                const visible = Object.fromEntries(Object.entries(value).filter(([p]) => all.has(p)));
                readable.set(visible, all);
                return { key, value: visible };
            });
        }
        const grants = new Map<string, { value: Record<string, unknown>; fields: Set<string>; key: Key }>();
        for (const document of documents) {
            const proposed =
                strategy === "eager"
                    ? [document]
                    : authorizationPlans(
                          document,
                          objectType,
                          query,
                          documents.length === 1,
                          keys.get(objectType)
                      );
            // A physical caller predicate may use semantics the logical IR cannot
            // express yet. Keep the original plan rather than changing behavior.
            const plans = proposed.some(
                (plan) =>
                    validateQueryDocument(ir, plan, { mode: "entity", inputs: options?.inputDefinitions })
                        .length
            )
                ? [document]
                : proposed;
            for (const plan of plans) {
                const result = yield* queryExecutor({
                    reader,
                    context,
                    inputs: options?.inputs,
                    inputDefinitions: options?.inputDefinitions,
                    mode: "entity",
                }).run(plan);
                for (const entity of result.entities) {
                    if (entity.source || entity.objectType !== objectType) continue;
                    const key = keyOf(entity.objectType, entity.key);
                    const grant = grants.get(key) ?? {
                        value: entity.value,
                        key: entity.key,
                        fields: new Set<string>(),
                    };
                    entity.properties.forEach((property) => grant.fields.add(property));
                    grants.set(key, grant);
                }
            }
        }
        const rows: Row<Record<string, unknown>>[] = [];
        for (const grant of grants.values()) {
            const value = Object.fromEntries(
                Object.entries(grant.value).filter(([property]) => grant.fields.has(property))
            );
            readable.set(value, grant.fields);
            rows.push({ key: grant.key, value });
        }
        return yield* Effect.try({
            try: () => evaluateQuery(rows, query),
            catch: () =>
                new BackendError({
                    operation: "loadSubset",
                    kind: "InvalidRequest",
                    message: "Invalid authorized subset query.",
                    retryable: false,
                }),
        });
    });
    // A key proves membership only in the snapshot that returned it. Never
    // reuse this reader for a second query, a mutable action or remote reads.
    const forSnapshotQuery = (visible: OntologyIR): QueryReader | undefined => {
        if (strategy === "eager" || documents.length !== 1) return;
        // Dynamic masks require value-by-value checks, even on a query that
        // appears to select only static fields (lookups may visit other types).
        for (const type of visible.objectTypes) {
            const fields = properties.guaranteed.get(type.name);
            if (!fields || type.properties.some((p) => !fields.has(p.name))) return;
        }
        const edges = inheritedGrants(documents[0]!, keys);
        if (!edges.size) return;
        const seen = new Map<string, Set<unknown>>();
        for (const { parent } of edges.values()) seen.set(parent, new Set());
        const prove = (type: string, query: Scan) => {
            const edge = edges.get(type);
            const fields = properties.guaranteed.get(type);
            if (!edge || !query.where || !fields || [...filterFields(query)].some((f) => !fields.has(f)))
                return;
            const parents = seen.get(edge.parent)!;
            if (!parents.size) return;
            // Every possible key must be authorized. An OR, negation or
            // an IN with a null cannot establish a restriction on this scan.
            const covered = conjuncts(query.where).some((term) => {
                const values = fieldValues(term, [edge.field]);
                return values?.length && values.every((key) => parents.has(key));
            });
            if (!covered) return;
            return {
                field: edge.field,
                mask: (rows: readonly Row<Record<string, unknown>>[]) =>
                    rows
                        .filter((row) => parents.has(row.value[edge.field]))
                        .map((row) => ({
                            key: row.key,
                            value: Object.fromEntries(
                                Object.entries(row.value).filter(([p]) => fields.has(p))
                            ),
                        })),
            };
        };
        return {
            ir: visible,
            loadSubset: Effect.fnUntraced(function* (type, query = {}) {
                const grant = prove(type, query);
                if (grant) return grant.mask(yield* reader.loadSubset(type, query));
                const rows = yield* loadSubset(type, query);
                const parents = seen.get(type);
                if (parents) for (const row of rows) parents.add(row.key);
                return rows;
            }),
            loadGroupedSubset:
                reader.loadGroupedSubset &&
                Effect.fnUntraced(function* (type, partition, query) {
                    const grant = prove(type, query);
                    if (!grant || partition.path.length !== 1 || partition.path[0] !== grant.field) return;
                    const rows = yield* reader.loadGroupedSubset!(type, partition, query);
                    return rows && grant.mask(rows);
                }),
        };
    };
    const tx: OwnedReadTransaction = {
        loadSubset,
        get: Effect.fnUntraced(function* (objectType, key) {
            const object = ir.objectTypes.find((t) => t.name === objectType);
            if (!object) return yield* denied("get");
            const rows = yield* loadSubset(objectType, { where: eq(ref(object.primaryKey), key), limit: 1 });
            return rows[0]?.value;
        }),
    };
    return {
        ...properties,
        forSnapshotQuery,
        reader: { ir, loadSubset } satisfies QueryReader,
        tx,
        canReadProperty: (entity: QueryEntity, property: string) =>
            readable.get(entity.value)?.has(property) ?? false,
    };
}
