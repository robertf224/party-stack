import { compileEffectStruct } from "@party-stack/ontology-spec/effect";
import {
    resolveQuerySource,
    booleanValue,
    equalValues,
    evaluateOperator,
    validateQueryDocument,
    selectedProperty,
} from "@party-stack/ontology-spec/query/ir";
import {
    bindLookupScope,
    certain,
    uncertain,
    resolveLookupReference,
    type LookupScope,
} from "@party-stack/ontology-spec/utils";
import { isRelatedFromForeignKeySource, resolveRelatedLink } from "@party-stack/ontology-spec/utils";
import { Effect, Schema } from "effect";
import { field, fieldExpression, and, eq, inArray, ne, not, or, type Filter } from "../model.js";
import { validateField } from "../ontology/fields.js";
import { withObjectSources } from "../ontology/sources.js";
import { reduceAggregate, timeBucketValue } from "./aggregate.js";
import { batchCorrelation, correlationBatchSize } from "./batch.js";
import { QuerySchema } from "./codec.js";
import { compareScalar, readField, scalarKey } from "./evaluate.js";
import { readRelationships, relationships, type Target } from "./relationships.js";
import type { ScalarProjection } from "../driver/index.js";
import type {
    Order,
    AggregateQuery,
    AggregateResult,
    Field,
    Key,
    Query as Scan,
    Row,
    Scalar,
} from "../model.js";
import type {
    EffectAttachmentReader,
    Expression,
    FieldDef,
    OntologyIR,
    Query,
    QueryDocument,
    QueryFrom,
    QuerySelection,
    QuerySource,
    TypeDef,
    ValidationIssue,
} from "@party-stack/ontology-spec";
import type { Uncertain } from "@party-stack/ontology-spec/utils";

export interface QueryReader<E> {
    readonly ir: OntologyIR;
    /** Read only handles obtained through visible entity properties. */
    readonly metadata?: EffectAttachmentReader<E>["metadata"];
    readonly untypedSources?: ReadonlySet<string>;
    readonly loadSubset: (
        objectType: string,
        subset?: Scan,
        /** Finite reads only. Includes identity and every input needed for local rechecks. */
        select?: readonly string[],
        /** Original offset + limit if a residual prevented pushing the window.
         * A ceiling for estimating work, never a license to truncate candidates. */
        requestedRows?: number
    ) => Effect.Effect<readonly Row<Record<string, unknown>>[], E>;
    /** Exact post-window values for a finite scalar projection. Never expose
     * this on a filtered reader unless it implements that same visibility. */
    readonly projectRows?: (
        objectType: string,
        scan: Scan,
        fields: readonly ScalarProjection[]
    ) => Effect.Effect<readonly Row<Record<string, unknown>>[] | undefined, E>;
    /** Expected matching rows before a window. Advisory, cheap and local to
     * the reader. Estimates choose probes and cannot substitute for them. */
    readonly estimateRows?: (objectType: string, scan: Scan) => number | undefined;
    /** Optional distinct foreign keys for choosing a read plan. May be stale.
     * A reader must only supply hints from its own visibility scope. */
    readonly referenceKeys?: (
        objectType: string,
        foreignKey: string,
        limit: number
    ) => Effect.Effect<readonly Key[] | undefined, E>;
    /** An exact conjunction of positive EXISTS correlations. Only the root
     * rows are returned, in the requested order and after the requested page. */
    readonly semijoin?: (
        objectType: string,
        scan: Scan,
        targets: readonly Target[]
    ) => Effect.Effect<readonly Row<Record<string, unknown>>[] | undefined, E>;
    /** Optional exact per-partition window, after this reader's filtering.
     * Authorization wrappers must omit this unless they can preserve that order. */
    readonly loadGroupedSubset?: (
        objectType: string,
        partition: Field,
        query: Scan
    ) => Effect.Effect<readonly Row<Record<string, unknown>>[] | undefined, E>;
    /** Optional native aggregation of one object type, after this reader's filtering.
     * Authorization wrappers must omit this unless their policy leaves every row visible. */
    readonly aggregate?: (
        objectType: string,
        query: AggregateQuery
    ) => Effect.Effect<AggregateResult | undefined, E>;
}
export interface QueryEntity {
    readonly source?: string;
    readonly objectType: string;
    readonly key: Key;
    readonly value: Record<string, unknown>;
    readonly properties: Set<string>;
}
/** The boundary chooses its own typed error; reader failures pass through unchanged. */
export interface QueryFailure {
    readonly kind: "InvalidRequest" | "InvalidResponse" | "Forbidden" | "NotImplemented";
    readonly message: string;
    readonly issues?: readonly ValidationIssue[];
}
export interface QueryExecutionOptions<E> {
    readonly reader: QueryReader<E>;
    readonly error: (failure: QueryFailure) => E;
    readonly sources?: Readonly<Record<string, QueryReader<E>>>;
    readonly inputs?: Record<string, unknown>;
    readonly inputDefinitions?: readonly FieldDef[];
    readonly knownInputs?: ReadonlySet<string>;
    readonly context?: Record<string, unknown>;
    readonly mode?: "projection" | "entity" | "pin";
    /** Only called after document and input validation. A declined document is
     * decomposed into independent roots before lowering correlated reads. */
    readonly pushdown?: (
        document: QueryDocument,
        inputs?: Record<string, unknown>
    ) => Effect.Effect<Record<string, unknown>, E> | undefined;
    readonly strategy?: "planned" | "reference";
    readonly canReadProperty?: (entity: QueryEntity, property: string) => boolean;
    /** A local maintainer can associate result rows with their sources even
     * when the projection omits the key. Never serialize this side information. */
    readonly onRows?: (values: readonly Record<string, unknown>[], keys: readonly Key[]) => void;
    /**
     * How grouped queries run. `evaluate` (the default) groups rows in memory when the reader
     * cannot aggregate the query natively. `pushdown` requires native aggregation, for readers
     * whose rows are remote: it fails rather than reading every row.
     */
    readonly aggregation?: "evaluate" | "pushdown";
}
type Scope = Map<string, unknown>;
const isScan = Schema.is(QuerySchema);
type Aggregate = Extract<Expression, { kind: "count" | "sum" | "avg" | "min" | "max" | "percentile" }>;
const aggregateKinds = new Set(["count", "sum", "avg", "min", "max", "percentile"]);
const isAggregate = (e: Expression): e is Aggregate => aggregateKinds.has(e.kind);

/** One finite execution. Readers own snapshot/cancellation guarantees; no state survives the call. */
export function queryExecutor<E>(options: QueryExecutionOptions<E>) {
    const entities = options.mode === "entity" || options.mode === "pin";
    const failure = (message: string, kind: QueryFailure["kind"] = "InvalidRequest") =>
        options.error({ kind, message });
    const fail = (message: string, kind?: QueryFailure["kind"]) => Effect.fail(failure(message, kind));
    const attempt = <A>(f: () => A) =>
        Effect.try({
            try: f,
            catch: (cause) => failure(cause instanceof Error ? cause.message : "Query evaluation failed."),
        });
    const ir = options.reader.ir;
    const definitions =
        options.sources &&
        Object.fromEntries(Object.entries(options.sources).map(([name, reader]) => [name, reader.ir]));
    const input = options.inputs ?? {},
        context = options.context ?? {};
    // An id (even with a caller-supplied source path) is not a grant. Only
    // values bound to a declared source property qualify. getAt enforces access.
    const files = new WeakMap<
        object,
        {
            reader: QueryReader<E>;
            attachment: import("@party-stack/ontology-spec/values").attachment;
            info: import("@party-stack/ontology-spec").AttachmentInfo;
        }
    >();
    const rowEntities = new WeakMap<object, QueryEntity>();
    const grants = new Map<string, QueryEntity>();
    // Lookup types of MAP bindings, kept beside the value scope each MAP body or row creates.
    const lookupScopes = new WeakMap<Scope, LookupScope>();
    // Per-execution candidates only; ordinary evaluation still checks each
    // parent's predicate, ordering and projection. Weak keys release old scopes.
    const batched = new WeakMap<Query, WeakMap<Scope, readonly Row<Record<string, unknown>>[]>>();
    // A group's scope maps to its input rows (evaluated in memory) or to the values a reader
    // computed for each aggregate node (pushed down).
    const groupRows = new WeakMap<Scope, readonly Scope[]>();
    const groupValues = new WeakMap<Scope, ReadonlyMap<Expression, unknown>>();
    const objectType = (ref: QuerySource): string => {
        if (!ref.objectType || ref.related) throw new Error("Expected a resolved object query source.");
        return ref.objectType;
    };
    const source = (ref: QuerySource) => {
        const reader = ref.ontology ? options.sources?.[ref.ontology] : options.reader;
        if (
            !reader ||
            (!reader.ir.objectTypes.some((t) => t.name === ref.objectType) &&
                !reader.untypedSources?.has(objectType(ref)))
        )
            throw new Error("Unknown query source.");
        return reader;
    };
    const install = (
        ref: QuerySource,
        reader: QueryReader<E>,
        rows: readonly Row<Record<string, unknown>>[]
    ) =>
        rows.map((row) => {
            const object = reader.ir.objectTypes.find((type) => type.name === ref.objectType);
            const value = object
                ? withObjectSources({
                      ir: reader.ir,
                      objectType: object,
                      object: row.value,
                      key: row.key,
                      onAttachment: (attachment) => files.set(attachment, { reader, attachment, info: {} }),
                  })
                : row.value;
            rowEntities.set(value, {
                source: ref.ontology,
                objectType: objectType(ref),
                key: row.key,
                value: row.value,
                properties: new Set(),
            });
            return { ...row, value };
        });
    const fetch = Effect.fnUntraced(function* (
        ref: QuerySource,
        scan: Scan = {},
        select?: readonly string[],
        requestedRows?: number
    ) {
        const reader = yield* attempt(() => source(ref));
        return install(ref, reader, yield* reader.loadSubset(objectType(ref), scan, select, requestedRows));
    });
    const fetchGrouped = Effect.fnUntraced(function* (ref: QuerySource, scan: Scan, partition: Field) {
        const reader = yield* attempt(() => source(ref));
        const rows = yield* (
            reader.loadGroupedSubset?.(objectType(ref), partition, scan) ?? Effect.succeed(undefined)
        );
        return rows === undefined ? undefined : install(ref, reader, rows);
    });
    const resolve = (type: TypeDef | undefined, seen = new Set<string>()): TypeDef | undefined => {
        if (type?.kind === "optional") return resolve(type.value.type, seen);
        if (type?.kind !== "reference") return type;
        if (seen.has(type.value.name)) return undefined;
        return resolve(
            ir.types.find((t) => t.name === type.value.name)?.type,
            new Set([...seen, type.value.name])
        );
    };
    const evaluate = Effect.fnUntraced(function* (
        e: Expression,
        locals: Scope = new Map()
    ): Effect.fn.Return<Uncertain<unknown>, E> {
        switch (e.kind) {
            case "literal":
                return certain(e.value.value);
            case "inputReference":
                return options.knownInputs && !options.knownInputs.has(e.value.name)
                    ? uncertain()
                    : certain(input[e.value.name]);
            case "user":
                return Object.hasOwn(context, "user") || resolve(ir.user)?.kind === "optional"
                    ? certain(context.user)
                    : uncertain();
            case "contextReference": {
                if (Object.hasOwn(context, e.value.name)) return certain(context[e.value.name]);
                const shape = resolve(ir.context?.type);
                let type =
                    shape?.kind === "struct"
                        ? shape.value.fields.find((f) => f.name === e.value.name)?.type
                        : undefined;
                const seen = new Set<string>();
                while (type?.kind === "reference" && !seen.has(type.value.name)) {
                    const name = type.value.name;
                    seen.add(name);
                    type = ir.types.find((t) => t.name === name)?.type;
                }
                return type?.kind === "optional" ? certain(undefined) : uncertain();
            }
            case "localReference":
                return locals.has(e.value.name) ? certain(locals.get(e.value.name)) : uncertain();
            case "getAt": {
                const value = yield* evaluate(e.value.source, locals);
                if (!value.certain) return value;
                let current = value.value;
                for (const property of e.value.path) {
                    if (current !== null && typeof current === "object") {
                        const entity = rowEntities.get(current);
                        if (entity && options.canReadProperty && !options.canReadProperty(entity, property))
                            return uncertain();
                        current = Object.hasOwn(current, property)
                            ? Reflect.get(current, property)
                            : undefined;
                    } else current = undefined;
                }
                return certain(current);
            }
            case "metadata": {
                const result = yield* evaluate(e.value.expression, locals);
                if (!result.certain || result.value == null) return result;
                const file = typeof result.value === "object" ? files.get(result.value) : undefined;
                if (!file)
                    return yield* fail("Metadata requires a readable attachment property.", "Forbidden");
                const { field } = e.value;
                const key = field === "width" || field === "height" ? "dimensions" : field;
                if (!Object.hasOwn(file.info, key)) {
                    if (!file.reader.metadata)
                        return yield* fail("Attachment metadata is unavailable.", "NotImplemented");
                    const info = yield* file.reader.metadata(file.attachment, { select: [key] });
                    // Providers often answer a size probe with type and name too.
                    for (const field of ["name", "type", "size", "dimensions"] as const)
                        if (field === key || info[field] != null)
                            Object.assign(file.info, { [field]: info[field] ?? undefined });
                }
                return certain(
                    field === "width" || field === "height" ? file.info.dimensions?.[field] : file.info[field]
                );
            }
            case "case": {
                for (const branch of e.value.branches) {
                    const c = yield* evaluate(branch.condition, locals);
                    if (!c.certain) return uncertain();
                    if (yield* attempt(() => booleanValue(c.value)))
                        return yield* evaluate(branch.result, locals);
                }
                return yield* evaluate(e.value.else, locals);
            }
            case "exists": {
                if (e.value.query.page?.limit === 0) return certain(false);
                const result = yield* queryRows(
                    {
                        ...e.value.query,
                        // Ordering cannot change existence, except when comparing
                        // rows with a keyset cursor. Neither projection nor an
                        // unavailable sort expression should block an EXISTS check.
                        orderBy: e.value.query.page?.after ? e.value.query.orderBy : undefined,
                        page: { ...e.value.query.page, limit: 1 },
                    },
                    locals,
                    true
                );
                return result.rows.length ? certain(true) : result.uncertain ? uncertain() : certain(false);
            }
            case "struct": {
                const result: Record<string, unknown> = Object.create(null);
                for (const f of e.value.fields) {
                    const v = yield* evaluate(f.value, locals);
                    if (!v.certain) return uncertain();
                    result[f.name] = v.value;
                }
                return certain(result);
            }
            case "map": {
                const list = yield* evaluate(e.value.source, locals);
                if (!list.certain || list.value === undefined) return list;
                if (!Array.isArray(list.value)) return yield* fail("Map source must be a list.");
                const result: unknown[] = [];
                const lookupScope = bindLookupScope(
                    ir,
                    e.value,
                    options.inputDefinitions,
                    lookupScopes.get(locals)
                );
                for (const item of list.value) {
                    const scope = new Map([...locals, [e.value.binding, item]]);
                    lookupScopes.set(scope, lookupScope);
                    const value = yield* evaluate(e.value.body, scope);
                    if (!value.certain) return uncertain();
                    result.push(value.value);
                }
                return certain(result);
            }
            case "lookup": {
                const key = yield* evaluate(e.value.reference, locals);
                if (!key.certain || key.value == null) return key;
                const reference = resolveLookupReference(
                    ir,
                    e.value.reference,
                    options.inputDefinitions,
                    lookupScopes.get(locals)
                );
                if (!reference)
                    return yield* fail(
                        "Lookup requires an input/context object-reference path or a MAP binding over one."
                    );
                const object = ir.objectTypes.find((t) => t.name === reference.objectType)!;
                const rows = yield* fetch(
                    { objectType: object.name },
                    { where: eq(field(object.primaryKey), key.value as Scalar), limit: 2 }
                );
                if (rows.length > 1)
                    return yield* fail("Object lookup returned multiple identities.", "InvalidResponse");
                return certain(rows[0]?.value);
            }
            case "related": {
                const owner = yield* evaluate(e.value.source, locals);
                if (!owner.certain || owner.value == null) return owner;
                const entity = typeof owner.value === "object" && rowEntities.get(owner.value);
                if (!entity) return yield* fail("Relationship source must be an ontology entity.");
                const reader = entity.source ? options.sources![entity.source]! : options.reader;
                const link = resolveRelatedLink(reader.ir, entity.objectType, e.value.link);
                if (!link) return yield* fail("Unknown relationship.");
                const ownFK = isRelatedFromForeignKeySource(link, entity.objectType, e.value.link);
                const target = reader.ir.objectTypes.find(
                    (t) => t.name === (ownFK ? link.target.objectType : link.source.objectType)
                )!;
                const key = ownFK ? readField(owner.value, field(...link.foreignKey.split("."))) : entity.key;
                if (key == null) return certain(!ownFK && link.cardinality === "many" ? [] : undefined);
                const rows = yield* fetch(
                    { ontology: entity.source, objectType: target.name },
                    {
                        where: eq(
                            ownFK ? field(target.primaryKey) : field(...link.foreignKey.split(".")),
                            key as Scalar
                        ),
                    }
                );
                if (!ownFK && link.cardinality === "many") return certain(rows.map((r) => r.value));
                if (rows.length > 1)
                    return yield* fail("To-one relationship returned multiple rows.", "InvalidResponse");
                return certain(rows[0]?.value);
            }
            case "subscribe":
            case "deriveEgress":
            case "createOntology":
            case "uuid":
            case "now":
                return yield* fail("Non-deterministic expressions require an action execution context.");
            case "timeBucket": {
                const value = yield* evaluate(e.value.expression, locals);
                if (!value.certain) return value;
                const timeZone = e.value.timeZone
                    ? yield* evaluate(e.value.timeZone, locals)
                    : certain(undefined);
                const origin = e.value.origin ? yield* evaluate(e.value.origin, locals) : certain(undefined);
                if (!timeZone.certain || !origin.certain) return uncertain();
                return certain(
                    yield* attempt(() =>
                        timeBucketValue(value.value, {
                            unit: e.value.unit,
                            step: e.value.step,
                            timeZone: timeZone.value,
                            origin: origin.value,
                        })
                    )
                );
            }
            case "count":
            case "sum":
            case "avg":
            case "min":
            case "max":
            case "percentile": {
                const computed = groupValues.get(locals);
                if (computed?.has(e)) return certain(computed.get(e));
                const rows = groupRows.get(locals);
                if (!rows) return yield* fail("Aggregates require a grouped query.");
                const values: unknown[] = [];
                for (const row of rows) {
                    if (e.value.where) {
                        const test = yield* evaluate(e.value.where, row);
                        if (!test.certain)
                            return yield* fail("An aggregate depends on unavailable data.", "Forbidden");
                        if (!(yield* attempt(() => booleanValue(test.value)))) continue;
                    }
                    if (!e.value.expression) {
                        values.push(true);
                        continue;
                    }
                    const value = yield* evaluate(e.value.expression, row);
                    if (!value.certain)
                        return yield* fail("An aggregate depends on unavailable data.", "Forbidden");
                    values.push(value.value);
                }
                return certain(
                    yield* attempt(() =>
                        reduceAggregate(e.kind, values, {
                            distinct: e.kind === "count" ? e.value.distinct : undefined,
                            fraction: e.kind === "percentile" ? e.value.fraction : undefined,
                        })
                    )
                );
            }
            default: {
                const nodes =
                    "expression" in e.value
                        ? [e.value.expression]
                        : "expressions" in e.value
                          ? e.value.expressions
                          : [e.value.left, e.value.right];
                const values: Uncertain<unknown>[] = [];
                for (const node of nodes) {
                    const v = yield* evaluate(node, locals);
                    values.push(v);
                    if (
                        (e.kind === "and" || e.kind === "or") &&
                        v.certain &&
                        (yield* attempt(() => booleanValue(v.value))) === (e.kind === "or")
                    )
                        break;
                    if (e.kind === "coalesce" && (!v.certain || v.value != null)) break;
                }
                return yield* attempt(() => evaluateOperator(e, values));
            }
        }
    });
    /** Normalize a spec filter into the storage subset over `rowBinding`: row fields stay
     * paths, other operands become literals, and anything else is not exact. */
    const lower = Effect.fnUntraced(function* (
        e: Expression,
        from: QueryFrom,
        locals: Scope
    ): Effect.fn.Return<{ where?: Filter; exact: boolean }, E> {
        if (e.kind === "literal" && typeof e.value.value === "boolean")
            return { where: e.value.value ? and() : or(), exact: true };
        if (e.kind === "and" || e.kind === "or") {
            const values = [];
            for (const expression of e.value.expressions) values.push(yield* lower(expression, from, locals));
            if (e.kind === "or" && values.some((v) => !v.exact)) return { exact: false };
            return {
                where:
                    e.kind === "and"
                        ? and(...values.flatMap((v) => (v.where ? [v.where] : [])))
                        : or(...values.flatMap((v) => (v.where ? [v.where] : []))),
                exact: values.every((v) => v.exact),
            };
        }
        if (e.kind === "not") {
            const v = yield* lower(e.value.expression, from, locals);
            return v.exact && v.where ? { where: not(v.where), exact: true } : { exact: false };
        }
        if (
            !("left" in e.value) ||
            !["eq", "ne", "lt", "lte", "gt", "gte", "in", "contains", "like", "ilike"].includes(e.kind)
        )
            return { exact: false };
        const rowField = (node: Expression): Field | undefined =>
            node.kind === "getAt" &&
            node.value.source.kind === "localReference" &&
            node.value.source.value.name === from.binding
                ? field(...node.value.path)
                : undefined;
        const declared = (path: Field, mode: boolean | "presence" | "length") => {
            const reader = source(from.source);
            const object = reader.ir.objectTypes.find((t) => t.name === from.source.objectType);
            // Logical equality also accepts lists/structs; physical scans accept scalar
            // fields (or scalar lists for CONTAINS, lists or strings for LENGTH) only.
            // Comparing any field with a missing value is a presence check, which they support.
            if (!object) return true;
            try {
                validateField(reader.ir, { name: object.name, definition: object }, path, mode);
                return true;
            } catch {
                return false;
            }
        };
        const operand = Effect.fnUntraced(function* (
            node: Expression,
            mode: boolean | "presence" = false
        ): Effect.fn.Return<Expression | undefined, E> {
            const path = rowField(node);
            if (path) return declared(path, mode) ? fieldExpression(path) : undefined;
            if (node.kind === "length") {
                const list = rowField(node.value.expression);
                if (list)
                    return declared(list, "length")
                        ? { kind: "length", value: { expression: fieldExpression(list) } }
                        : undefined;
            }
            const value = yield* evaluate(node, locals);
            if (!value.certain) return undefined;
            try {
                scalarKey(value.value);
                return { kind: "literal", value: { value: value.value } };
            } catch {
                return undefined;
            }
        });
        const missing = (node: Expression) =>
            node.kind === "literal" && (node.value as { readonly value?: unknown }).value == null;
        const presence = (other: Expression) =>
            (e.kind === "eq" || e.kind === "ne") && missing(other) ? ("presence" as const) : false;
        const a = yield* operand(e.value.left, e.kind === "contains" || presence(e.value.right));
        if (!a) return { exact: false };
        if (e.kind === "in") {
            const b = yield* evaluate(e.value.right, locals);
            if (!b.certain || !Array.isArray(b.value)) return { exact: false };
            try {
                b.value.forEach(scalarKey);
            } catch {
                return { exact: false };
            }
            return { where: inArray(a, b.value as Scalar[]), exact: true };
        }
        const b = yield* operand(e.value.right, presence(e.value.left));
        if (!b) return { exact: false };
        const where = { kind: e.kind, value: { left: a, right: b } } as Filter;
        if (e.kind === "eq" || e.kind === "ne") return { where, exact: true };
        if (e.kind === "contains") return a.kind === "getAt" ? { where, exact: true } : { exact: false };
        if (e.kind === "like" || e.kind === "ilike")
            return b.kind === "literal" && typeof b.value.value === "string"
                ? { where, exact: true }
                : { exact: false };
        // Storage orders every value; a logical ordered comparison is false for a missing operand.
        if (missing(a) || missing(b)) return { where: or(), exact: true };
        // Storage orders missing and null below every value, so a missing field can satisfy only the
        // side of a comparison it is less than: guard a field only where that would happen.
        const below = (other: Expression, side: "left" | "right") =>
            other.kind === "literal"
                ? side === "left"
                    ? e.kind === "lt" || e.kind === "lte"
                    : e.kind === "gt" || e.kind === "gte"
                : true;
        const guards = (
            [
                [a, b, "left"],
                [b, a, "right"],
            ] as const
        ).flatMap(([node, other, side]) =>
            node.kind === "getAt" && below(other, side) ? [ne(node, undefined), ne(node, null)] : []
        );
        return { where: guards.length ? and(...guards, where) : where, exact: true };
    });
    const resolveQuery = (query: Query, parent: Scope): Query => {
        if (!query.from.source.related) return query;
        const bindings = new Map<string, { objectType: string; ontology?: string }>();
        for (const [binding, value] of parent) {
            const entity = value && typeof value === "object" ? rowEntities.get(value) : undefined;
            if (entity) bindings.set(binding, { objectType: entity.objectType, ontology: entity.source });
        }
        const resolved = resolveQuerySource(ir, query.from, bindings, definitions);
        return {
            ...query,
            from: { ...query.from, source: resolved.source },
            where:
                resolved.correlation && query.where
                    ? { kind: "and", value: { expressions: [resolved.correlation, query.where] } }
                    : (resolved.correlation ?? query.where),
        };
    };
    // Projection is a physical read hint. Never narrow a grant, a pin, a correlated
    // parent, or an aggregate input. A bare row reference needs the entire object.
    const projection = (q: Query) => {
        if (
            entities ||
            options.strategy === "reference" ||
            options.canReadProperty ||
            q.groupBy ||
            !q.select.length ||
            q.select.some((s) => s.kind !== "field")
        )
            return undefined;
        const object = source(q.from.source).ir.objectTypes.find((t) => t.name === q.from.source.objectType);
        if (!object) return undefined;
        const fields = new Set([object.primaryKey]);
        const visit = (node: unknown): boolean => {
            if (!node || typeof node !== "object") return true;
            const e = node as Expression;
            if (e.kind === "literal") return true;
            if (e.kind === "localReference") return false;
            if (e.kind === "getAt" && e.value.source.kind === "localReference") {
                const name = e.value.path[0];
                if (
                    !name ||
                    e.value.source.value.name !== q.from.binding ||
                    !object.properties.some((p) => p.name === name)
                )
                    return false;
                fields.add(name);
                return true;
            }
            return Object.values(node).every(visit);
        };
        return visit([q.select, q.where, q.orderBy]) ? [...fields] : undefined;
    };
    const relatedRows = Effect.fnUntraced(function* (q: Query, parent: Scope, scan: Scan) {
        const plan = yield* attempt(() => relationships(ir, q, definitions));
        if (!plan) return;
        const root = plan.where ? yield* lower(plan.where, q.from, parent) : { exact: true };
        if (!root.exact) return;
        const targets = new Map<Target, QueryReader<E>>();
        for (const link of plan.links) {
            const predicate = link.where ? yield* lower(link.where, link.from, parent) : { exact: true };
            if (!predicate.exact) return;
            targets.set(
                {
                    objectType: objectType(link.from.source),
                    primaryKey: link.primaryKey,
                    relatedKey: link.relatedKey,
                    rootKey: link.rootKey,
                    where: predicate.where,
                    flip: link.flip,
                },
                source(link.from.source)
            );
        }
        const reader = source(q.from.source);
        const rows = yield* readRelationships(
            reader,
            plan,
            Object.assign({ ...scan, where: root.where }, q.page),
            [...targets.keys()],
            options.error,
            (target) => targets.get(target)!
        );
        return install(q.from.source, reader, rows);
    });
    // Finite queries, subscription inputs and object subsets must agree on
    // the exact same field ordering and whether it is safe to push a page.
    type ScanSource = Pick<Query, "from" | "where" | "orderBy" | "page">;
    function storageOrder(q: ScanSource) {
        const order: Order[] = [];
        for (const { expression: e, direction, nulls } of q.orderBy ?? []) {
            if (
                e.kind !== "getAt" ||
                e.value.source.kind !== "localReference" ||
                e.value.source.value.name !== q.from.binding
            )
                return;
            order.push({ field: field(...e.value.path), direction, nulls });
        }
        return order;
    }
    const scanPlan = Effect.fnUntraced(function* (q: ScanSource, parent: Scope) {
        const candidate =
            options.strategy === "reference"
                ? { exact: false }
                : q.where
                  ? yield* lower(q.where, q.from, parent)
                  : { exact: true };
        const orderBy = storageOrder(q);
        const directOrder = orderBy !== undefined;
        const pushedPage = candidate.exact && directOrder && !options.canReadProperty;
        const scan = {
            where: candidate.where,
            ...(orderBy?.length ? { orderBy } : {}),
            ...(pushedPage ? q.page : undefined),
        };
        if (!isScan(scan)) return yield* fail("Invalid subset window or operands.");
        return { scan, exact: candidate.exact, directOrder, pushedPage };
    });
    const queryRows = Effect.fnUntraced(function* (
        original: Query,
        parent: Scope,
        allowUncertain = false
    ): Effect.fn.Return<
        {
            rows: { row: Row<Record<string, unknown>>; scope: Scope; order: unknown[] }[];
            uncertain: boolean;
        },
        E
    > {
        const q = original.from.source.related
            ? yield* attempt(() => resolveQuery(original, parent))
            : original;
        let uncertain = false;
        const { scan, exact, directOrder, pushedPage } = yield* scanPlan(q, parent);
        const prefetched = batched.get(original)?.get(parent);
        const joined =
            !exact &&
            directOrder &&
            !prefetched &&
            !options.canReadProperty &&
            options.strategy !== "reference" &&
            !allowUncertain
                ? yield* relatedRows(q, parent, scan)
                : undefined;
        const accepted: { row: Row<Record<string, unknown>>; scope: Scope; order: unknown[] }[] = [];
        const compare = (left: unknown[], leftKey: unknown, right: unknown[], rightKey: unknown): number => {
            for (const [i, order] of (q.orderBy ?? []).entries()) {
                const x = left[i],
                    y = right[i];
                if (order.nulls && (x == null || y == null)) {
                    if (x == null && y == null) continue;
                    return (x == null ? -1 : 1) * (order.nulls === "first" ? 1 : -1);
                }
                const c = compareScalar(x, y);
                if (c) return c * (order.direction === "desc" ? -1 : 1);
            }
            return compareScalar(leftKey, rightKey);
        };
        // Raw table sources support exact keyset paging. A computed Top K can
        // scan bounded pages without retaining every matching metadata row.
        const paged =
            options.strategy !== "reference" &&
            !prefetched &&
            !directOrder &&
            q.page?.limit !== undefined &&
            source(q.from.source).untypedSources?.has(objectType(q.from.source));
        const keep = (q.page?.offset ?? 0) + (q.page?.limit ?? 0);
        const accept = Effect.fnUntraced(function* (row: Row<Record<string, unknown>>) {
            const scope = new Map([...parent, [q.from.binding, row.value]]);
            const lookupScope = lookupScopes.get(parent);
            if (lookupScope) {
                const rows = new Map(lookupScope);
                rows.delete(q.from.binding);
                lookupScopes.set(scope, rows);
            }
            if (q.where && !joined) {
                const test = yield* evaluate(q.where, scope);
                if (!test.certain) {
                    if (!allowUncertain)
                        return yield* fail("A query filter depends on unavailable data.", "Forbidden");
                    uncertain = true;
                    return;
                }
                if (!(yield* attempt(() => booleanValue(test.value)))) return;
            }
            const order: unknown[] = [];
            for (const o of q.orderBy ?? []) {
                const value = yield* evaluate(o.expression, scope);
                if (!value.certain) {
                    if (!allowUncertain)
                        return yield* fail("Ordering depends on unavailable data.", "Forbidden");
                    uncertain = true;
                    return;
                }
                order.push(value.value);
            }
            if (paged && q.page?.after && compare(order, row.key, q.page.after.values, q.page.after.key) <= 0)
                return;
            const entry = { row, scope, order };
            if (!paged) {
                accepted.push(entry);
                return;
            }
            let low = 0,
                high = accepted.length;
            while (low < high) {
                const mid = (low + high) >>> 1;
                const other = accepted[mid]!;
                if (compare(other.order, other.row.key, order, row.key) <= 0) low = mid + 1;
                else high = mid;
            }
            if (low < keep) accepted.splice(low, 0, entry);
            if (accepted.length > keep) accepted.pop();
        });
        if (paged) {
            if (!keep) return { rows: accepted, uncertain };
            let after: Scan["after"];
            for (;;) {
                const rows = yield* fetch(q.from.source, { ...scan, limit: 256, after });
                for (const row of rows) yield* accept(row);
                if (rows.length < 256) break;
                after = { values: [], key: rows.at(-1)!.key };
            }
        } else {
            const rows =
                joined ??
                prefetched ??
                (yield* fetch(
                    q.from.source,
                    scan,
                    projection(q),
                    pushedPage || q.page?.limit === undefined ? undefined : keep
                ))!;
            for (const row of rows) yield* accept(row);
        }
        yield* attempt(() => accepted.sort((a, b) => compare(a.order, a.row.key, b.order, b.row.key)));
        if (joined || pushedPage || prefetched) return { rows: accepted, uncertain };
        const after = q.page?.after;
        const filtered = after
            ? yield* attempt(() =>
                  accepted.filter((a) => compare(a.order, a.row.key, after.values, after.key) > 0)
              )
            : accepted;
        return {
            rows: filtered.slice(
                q.page?.offset ?? 0,
                q.page?.limit === undefined ? undefined : (q.page.offset ?? 0) + q.page.limit
            ),
            uncertain,
        };
    });
    const prepareChildren = Effect.fnUntraced(function* (
        items: readonly QuerySelection[],
        parents: readonly Scope[]
    ) {
        if (options.strategy === "reference" || options.canReadProperty || parents.length < 2) return;
        for (const item of items) {
            if (item.kind !== "sub" || item.value.query.groupBy) continue;
            const query = item.value.query.from.source.related
                ? yield* attempt(() => resolveQuery(item.value.query, parents[0]!))
                : item.value.query;
            const windowed = query.page?.limit !== undefined || query.page?.offset !== undefined;
            if (query.page?.after || (windowed && !source(query.from.source).loadGroupedSubset)) continue;
            const plan = batchCorrelation(query, windowed);
            if (!plan) continue;
            const orderBy = windowed ? storageOrder(query) : undefined;
            if (windowed && !orderBy) continue;
            const residual = plan.residual
                ? yield* lower(plan.residual, query.from, parents[0]!)
                : { exact: true, where: undefined };
            if (!residual.exact) continue;
            const keys = new Map<string, { value: Scalar; parents: Scope[] }>();
            let eligible = true;
            for (const parent of parents) {
                const value = yield* evaluate(plan.parent, parent);
                if (!value.certain) {
                    eligible = false;
                    break;
                }
                let key: string;
                try {
                    key = scalarKey(value.value);
                } catch {
                    eligible = false;
                    break;
                }
                const group = keys.get(key) ?? { value: value.value as Scalar, parents: [] };
                group.parents.push(parent);
                keys.set(key, group);
            }
            if (!eligible) continue;
            const candidates = new WeakMap<Scope, readonly Row<Record<string, unknown>>[]>();
            const groups = [...keys.entries()];
            const path = field(...plan.path);
            for (let offset = 0; offset < groups.length; offset += correlationBatchSize) {
                const chunk = groups.slice(offset, offset + correlationBatchSize);
                const grouped = new Map(chunk.map(([key]) => [key, [] as Row<Record<string, unknown>>[]]));
                const scan: Scan = {
                    where: and(
                        inArray(
                            path,
                            chunk.map(([, group]) => group.value)
                        ),
                        ...(residual.where ? [residual.where] : [])
                    ),
                    ...(windowed
                        ? {
                              limit: query.page?.limit,
                              offset: query.page?.offset,
                              orderBy: orderBy?.length ? orderBy : undefined,
                          }
                        : {}),
                };
                const rows = windowed
                    ? yield* fetchGrouped(query.from.source, scan, path)
                    : yield* fetch(query.from.source, scan);
                if (!rows) {
                    eligible = false;
                    break;
                }
                for (const row of rows) {
                    let key: string;
                    try {
                        key = scalarKey(readField(row.value, path));
                    } catch {
                        eligible = false;
                        break;
                    }
                    grouped.get(key)?.push(row);
                }
                if (!eligible) break;
                for (const [key, group] of chunk)
                    for (const parent of group.parents) candidates.set(parent, grouped.get(key)!);
            }
            if (eligible) batched.set(item.value.query, candidates);
        }
    });
    /** Lower a scalar row expression for native aggregation: row fields become storage paths,
     * expressions independent of the row become literals, and time buckets keep their shape. */
    const lowerScalar = Effect.fnUntraced(function* (
        e: Expression,
        from: QueryFrom,
        locals: Scope
    ): Effect.fn.Return<Expression | undefined, E> {
        if (
            e.kind === "getAt" &&
            e.value.source.kind === "localReference" &&
            e.value.source.value.name === from.binding
        )
            return fieldExpression(field(...e.value.path));
        if (e.kind === "timeBucket") {
            const expression = yield* lowerScalar(e.value.expression, from, locals);
            const options: { timeZone?: Expression; origin?: Expression } = {};
            for (const name of ["timeZone", "origin"] as const) {
                const node = e.value[name];
                if (!node) continue;
                const value = yield* evaluate(node, locals);
                if (!value.certain) return undefined;
                options[name] = { kind: "literal", value: { value: value.value } };
            }
            return expression && { kind: "timeBucket", value: { ...e.value, expression, ...options } };
        }
        // The row binding is not in `locals`, so anything reading the row is uncertain here.
        const value = yield* evaluate(e, locals);
        if (!value.certain) return undefined;
        try {
            scalarKey(value.value);
        } catch {
            return undefined;
        }
        return { kind: "literal", value: { value: value.value } };
    });
    /** Every aggregate node in a grouped query's select and orderBy, outside nested queries. */
    const aggregatesOf = (q: Query): Aggregate[] => {
        const found: Aggregate[] = [];
        const visit = (e: Expression): void => {
            if (isAggregate(e)) {
                found.push(e);
                return;
            }
            switch (e.kind) {
                case "exists":
                case "literal":
                case "inputReference":
                case "user":
                case "contextReference":
                case "localReference":
                case "subscribe":
                case "deriveEgress":
                case "createOntology":
                case "uuid":
                case "now":
                    return;
                case "getAt":
                case "related":
                    return visit(e.value.source);
                case "lookup":
                    return visit(e.value.reference);
                case "struct":
                    return e.value.fields.forEach((f) => visit(f.value));
                case "map":
                    visit(e.value.source);
                    return visit(e.value.body);
                case "case":
                    e.value.branches.forEach((b) => (visit(b.condition), visit(b.result)));
                    return visit(e.value.else);
                case "not":
                case "cast":
                case "metadata":
                case "length":
                case "timeBucket":
                    return visit(e.value.expression);
                case "and":
                case "or":
                case "concat":
                case "coalesce":
                    return e.value.expressions.forEach(visit);
                default:
                    visit(e.value.left);
                    return visit(e.value.right);
            }
        };
        const selections = (items: readonly QuerySelection[]): void =>
            items.forEach((item) => {
                if (item.kind === "field") visit(item.value.expression);
                else if (item.kind === "selectCase") {
                    item.value.branches.forEach((b) => (visit(b.condition), selections(b.select)));
                    selections(item.value.else ?? []);
                }
            });
        selections(q.select);
        q.orderBy?.forEach((order) => visit(order.expression));
        return found;
    };
    /** Lower once for both native readers and maintained local groups.
     * The result maps every use of a measure back to its single computed value. */
    const lowerGroup = Effect.fnUntraced(function* (
        q: Query & { groupBy: NonNullable<Query["groupBy"]> },
        parent: Scope
    ) {
        if (options.strategy === "reference" || options.canReadProperty) return;
        const where = q.where ? yield* lower(q.where, q.from, parent) : { exact: true };
        if (!where.exact) return undefined;
        const keys: { name: string; expression: Expression }[] = [];
        for (const key of q.groupBy.keys) {
            const expression = yield* lowerScalar(key.expression, q.from, parent);
            if (!expression) return undefined;
            keys.push({ name: key.name, expression });
        }
        const nodes = aggregatesOf(q);
        // Identical aggregates (one in select, one in orderBy) are one measure.
        const measureOf = new Map<Expression, string>();
        // Providers return keys and measures together in one row.
        const reserved = new Set(keys.map((key) => key.name));
        const named: { node: Expression; name: string }[] = [];
        let ordinal = 0;
        const measures: { name: string; expression: Expression }[] = [];
        for (const node of nodes) {
            const existing = named.find((candidate) => equalValues(candidate.node, node));
            if (existing) {
                measureOf.set(node, existing.name);
                continue;
            }
            while (reserved.has(`m${ordinal}`)) ordinal++;
            const name = `m${ordinal++}`;
            named.push({ node, name });
            measureOf.set(node, name);
            const expression = node.value.expression
                ? yield* lowerScalar(node.value.expression, q.from, parent)
                : undefined;
            if (node.value.expression && !expression) return undefined;
            const filter = node.value.where ? yield* lower(node.value.where, q.from, parent) : undefined;
            if (filter && (!filter.exact || !filter.where)) return undefined;
            measures.push({
                name,
                expression: {
                    kind: node.kind,
                    value: {
                        ...node.value,
                        ...(expression ? { expression } : {}),
                        ...(filter?.where ? { where: filter.where } : {}),
                    },
                } as Expression,
            });
        }
        const query: AggregateQuery = {
            ...(where.where ? { where: where.where } : {}),
            keys,
            measures,
            accuracy: q.accuracy ?? "exact",
        };
        return { query, measureOf };
    });
    /** Native aggregation, when the reader has it and every part of the query lowers exactly. */
    const pushGrouped = Effect.fnUntraced(function* (
        q: Query & { groupBy: NonNullable<Query["groupBy"]> },
        parent: Scope
    ): Effect.fn.Return<{ groups: Scope[]; approximate: boolean; truncated: boolean } | undefined, E> {
        if (options.strategy === "reference" || options.canReadProperty) return undefined;
        const reader = yield* attempt(() => source(q.from.source));
        if (!reader.aggregate) return undefined;
        const plan = yield* lowerGroup(q, parent);
        if (!plan) return undefined;
        const result = yield* reader.aggregate(objectType(q.from.source), plan.query);
        if (!result) return undefined;
        if ((q.accuracy ?? "exact") === "exact" && (result.approximate || result.truncated))
            return yield* fail("An exact aggregate returned an estimate.", "InvalidResponse");
        const groups = result.rows.map((row) => {
            const scope: Scope = new Map(parent);
            scope.set(
                q.groupBy.binding,
                Object.fromEntries(plan.query.keys.map((key) => [key.name, row[key.name]]))
            );
            groupValues.set(scope, new Map([...plan.measureOf].map(([node, name]) => [node, row[name]])));
            return scope;
        });
        return { groups, approximate: result.approximate, truncated: result.truncated };
    });
    /** Group rows in memory: the exact reference semantics every native aggregation must match. */
    const evaluateGrouped = Effect.fnUntraced(function* (
        q: Query & { groupBy: NonNullable<Query["groupBy"]> },
        parent: Scope
    ): Effect.fn.Return<Scope[], E> {
        const { rows } = yield* queryRows(
            {
                ...q,
                groupBy: undefined,
                accuracy: undefined,
                orderBy: undefined,
                page: undefined,
                select: [],
            },
            parent
        );
        const groups = new Map<string, { keys: Record<string, unknown>; rows: Scope[] }>();
        for (const row of rows) {
            const keys: Record<string, unknown> = Object.create(null);
            const parts: string[] = [];
            for (const key of q.groupBy.keys) {
                const value = yield* evaluate(key.expression, row.scope);
                if (!value.certain)
                    return yield* fail("A group key depends on unavailable data.", "Forbidden");
                keys[key.name] = value.value;
                parts.push(yield* attempt(() => scalarKey(value.value)));
            }
            const id = JSON.stringify(parts);
            const group = groups.get(id) ?? { keys, rows: [] };
            group.rows.push(row.scope);
            groups.set(id, group);
        }
        // Aggregating with no keys yields one group, even over no rows.
        if (!q.groupBy.keys.length && !groups.size) groups.set("[]", { keys: Object.create(null), rows: [] });
        return [...groups.values()].map((group) => {
            const scope: Scope = new Map(parent);
            scope.set(q.groupBy.binding, group.keys);
            groupRows.set(scope, group.rows);
            return scope;
        });
    });
    const selectGrouped = Effect.fnUntraced(function* (
        item: Extract<QuerySelection, { kind: "sub" }>,
        parent: Scope
    ): Effect.fn.Return<unknown, E> {
        const original = item.value.query;
        const resolved = original.from.source.related
            ? yield* attempt(() => resolveQuery(original, parent))
            : original;
        const q = { ...resolved, groupBy: resolved.groupBy! };
        const pushed = yield* pushGrouped(q, parent);
        if (!pushed && options.aggregation === "pushdown")
            return yield* fail("This source cannot aggregate this query.", "NotImplemented");
        const groups = pushed?.groups ?? (yield* evaluateGrouped(q, parent));
        const ordered: { scope: Scope; order: unknown[]; key: string }[] = [];
        for (const scope of groups) {
            const order: unknown[] = [];
            for (const o of q.orderBy ?? []) {
                const value = yield* evaluate(o.expression, scope);
                if (!value.certain) return yield* fail("Ordering depends on unavailable data.", "Forbidden");
                order.push(value.value);
            }
            const keys = scope.get(q.groupBy.binding) as Record<string, unknown>;
            ordered.push({
                scope,
                order,
                key: yield* attempt(() => JSON.stringify(q.groupBy.keys.map((k) => scalarKey(keys[k.name])))),
            });
        }
        yield* attempt(() =>
            ordered.sort((a, b) => {
                for (const [i, order] of (q.orderBy ?? []).entries()) {
                    const x = a.order[i],
                        y = b.order[i];
                    if (order.nulls && (x == null || y == null)) {
                        if (x == null && y == null) continue;
                        return (x == null ? -1 : 1) * (order.nulls === "first" ? 1 : -1);
                    }
                    const c = compareScalar(x, y);
                    if (c) return c * (order.direction === "desc" ? -1 : 1);
                }
                return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
            })
        );
        const offset = q.page?.offset ?? 0;
        const window = ordered.slice(offset, q.page?.limit === undefined ? undefined : offset + q.page.limit);
        if (item.value.cardinality === "one" && window.length > 1)
            return yield* fail("A singular subquery returned multiple rows.");
        const values: Record<string, unknown>[] = [];
        for (const group of window) values.push(yield* select(q.select, group.scope));
        const approximate = pushed?.approximate ?? false;
        const truncated = pushed?.truncated ?? false;
        if (item.value.cardinality === "one")
            return q.accuracy === "approximate" ? { row: values[0], approximate, truncated } : values[0];
        return q.accuracy === "approximate" ? { rows: values, approximate, truncated } : values;
    });
    type SubSelection = Extract<QuerySelection, { kind: "sub" }>;
    // Lower plain column reads around a cast together. Literals (for example a
    // new field's default) need no SQL. Compute dynamic or nested projections
    // normally. The driver may only consume a window it can prove exact.
    const projectRows = Effect.fnUntraced(function* (q: Query, parent: Scope) {
        const reader = yield* attempt(() => source(q.from.source));
        if (!reader.projectRows) return;
        const fields: ScalarProjection[] = [];
        for (const field of q.select) {
            if (field.kind !== "field") return;
            const { name, expression: e } = field.value;
            if (e.kind === "literal") {
                const literal = e.value.value;
                if (
                    literal != null &&
                    typeof literal !== "number" &&
                    typeof literal !== "boolean" &&
                    typeof literal !== "string"
                )
                    return;
                fields.push({ name, literal });
                continue;
            }
            const path = selectedProperty(e.kind === "cast" ? e.value.expression : e);
            if (!path || path.binding !== q.from.binding) return;
            fields.push({
                name,
                property: path.property,
                ...(e.kind === "cast" && { cast: e.value.target }),
            });
        }
        const { scan, pushedPage } = yield* scanPlan(q, parent);
        if (!pushedPage) return;
        return yield* reader.projectRows(objectType(q.from.source), scan, fields);
    });
    const selectSub = Effect.fnUntraced(function* (
        item: SubSelection,
        scope: Scope
    ): Effect.fn.Return<unknown, E> {
        if (item.value.query.groupBy) return yield* selectGrouped(item, scope);
        if (
            item.value.cardinality === "many" &&
            !scope.size &&
            !item.value.query.from.source.related &&
            !entities &&
            !options.canReadProperty &&
            options.strategy !== "reference" &&
            item.value.query.select.some((s) => s.kind === "field" && s.value.expression.kind === "cast")
        ) {
            const projected = yield* projectRows(item.value.query, scope);
            if (projected) {
                const values = projected.map((row) => row.value);
                options.onRows?.(
                    values,
                    projected.map((row) => row.key)
                );
                return values;
            }
        }
        const { rows } = yield* queryRows(item.value.query, scope);
        if (item.value.cardinality === "one" && rows.length > 1)
            return yield* fail("A singular subquery returned multiple rows.");
        const values = [];
        yield* prepareChildren(
            item.value.query.select,
            rows.map((row) => row.scope)
        );
        for (const row of rows) {
            if (entities) {
                const entity = rowEntities.get(row.row.value)!;
                const reader = source({ objectType: entity.objectType, ontology: entity.source });
                const id = JSON.stringify([entity.source ?? "", entity.objectType, entity.key]);
                const grant = grants.get(id) ?? {
                    ...entity,
                    properties: new Set([
                        reader.ir.objectTypes.find((t) => t.name === entity.objectType)!.primaryKey,
                    ]),
                };
                grants.set(id, grant);
            }
            values.push(yield* select(item.value.query.select, row.scope));
        }
        if (item.value.cardinality === "many" && !options.canReadProperty && !entities && scope.size === 0)
            options.onRows?.(
                values,
                rows.map((r) => r.row.key)
            );
        return item.value.cardinality === "one" ? values[0] : values;
    });
    const select = Effect.fnUntraced(function* (
        items: readonly QuerySelection[],
        scope: Scope
    ): Effect.fn.Return<Record<string, unknown>, E> {
        const output: Record<string, unknown> = Object.create(null);
        // Sibling subqueries read independent sources, so they run at once: a selection of
        // several sources waits for the slowest read, not for all of them in turn. The output is
        // still assembled in selection order.
        const subs = items.filter((item): item is SubSelection => item.kind === "sub");
        const subValues = new Map<SubSelection, unknown>();
        if (subs.length > 1) {
            const values = yield* Effect.forEach(subs, (item) => selectSub(item, scope), {
                concurrency: "unbounded",
            });
            subs.forEach((item, index) => subValues.set(item, values[index]));
        }
        for (const item of items) {
            if (item.kind === "selectCase") {
                let selected = item.value.else ?? [];
                for (const b of item.value.branches) {
                    const c = yield* evaluate(b.condition, scope);
                    if (!c.certain) return yield* fail("A selection condition is not known.", "Forbidden");
                    if (yield* attempt(() => booleanValue(c.value))) {
                        selected = b.select;
                        break;
                    }
                }
                Object.assign(output, yield* select(selected, scope));
            } else if (item.kind === "sub") {
                output[item.value.name] = subValues.has(item)
                    ? subValues.get(item)
                    : yield* selectSub(item, scope);
            } else {
                const value = yield* evaluate(item.value.expression, scope);
                if (value.certain) output[item.value.name] = value.value;
                if (entities) {
                    const property = selectedProperty(item.value.expression);
                    const entity = property && rowEntities.get(scope.get(property.binding) as object);
                    if (entity) {
                        const id = JSON.stringify([entity.source ?? "", entity.objectType, entity.key]);
                        const grant = grants.get(id) ?? { ...entity, properties: new Set<string>() };
                        grant.properties.add(property!.property);
                        grants.set(id, grant);
                    }
                }
            }
        }
        return output;
    });
    const planDocument = Effect.fnUntraced(function* (document: QueryDocument) {
        const issues = yield* attempt(() =>
            validateQueryDocument(ir, document, {
                untypedSources: options.reader.untypedSources,
                untypedContext: options.reader.untypedSources !== undefined,
                mode: options.mode,
                inputs: options.inputDefinitions,
                sources: definitions,
            })
        );
        if (issues.length)
            return yield* Effect.fail(
                options.error({
                    kind: "InvalidRequest",
                    message: "Invalid query definition.",
                    issues,
                })
            );
        // A native projection must never bypass entity grants or policy checks.
        const native =
            !entities && !options.canReadProperty && options.strategy !== "reference"
                ? options.pushdown
                : undefined;
        const residual: QuerySelection[] = [];
        const plan = (fragment: QueryDocument): Effect.Effect<Record<string, unknown>, E> => {
            const accepted = native?.(fragment, options.inputs);
            if (accepted) return accepted;
            // Split only at independent boundaries. Correlated children stay
            // attached to their parent until lower() binds its actual rows.
            if (native && fragment.select.length > 1) {
                const mid = Math.floor(fragment.select.length / 2);
                return Effect.all(
                    [
                        plan({ ...fragment, select: fragment.select.slice(0, mid) }),
                        plan({ ...fragment, select: fragment.select.slice(mid) }),
                    ],
                    { concurrency: "unbounded" }
                ).pipe(Effect.map(([left, right]) => ({ ...left, ...right })));
            }
            if (native) for (const root of fragment.select) residual.push(root);
            return select(fragment.select, new Map());
        };
        const execution = plan(document);
        return {
            // Only the roots that reach the portable evaluator may need local
            // indexes. Planning performs no I/O and binds no transaction.
            residual: !native ? document : residual.length ? { ...document, select: residual } : undefined,
            run: execution.pipe(Effect.map((value) => ({ value, entities: [...grants.values()] }))),
        };
    });
    return {
        evaluate,
        lower,
        /** A subscription may use a scan as its only input when no residual
         * predicate, ordering or window still needs evaluating. */
        lowerScan: Effect.fnUntraced(function* (query: ScanSource): Effect.fn.Return<Scan | undefined, E> {
            const { scan, pushedPage } = yield* scanPlan(query, new Map());
            return pushedPage ? scan : undefined;
        }),
        lowerGroup,
        /** Choose native roots and the remaining local document before acquiring
         * a snapshot. Bind this executor and run its plan once per evaluation. */
        plan: planDocument,
        run: (document: QueryDocument) => Effect.flatMap(planDocument(document), (plan) => plan.run),
    };
}
/** Bind and validate inputs once for a physical plan or a finite execution. */
export const prepareQuery = Effect.fnUntraced(function* <E>(
    document: QueryDocument,
    options: QueryExecutionOptions<E>
) {
    // Infrastructure schemas validate values; query IR validation checks their use.
    // Only the input fields vary per query. Reuse the validated ontology's
    // reference registry instead of compiling all its actions and objects.
    const fields = options.inputDefinitions ?? document.inputs;
    const schema = yield* Effect.try({
        try: () => compileEffectStruct(options.reader.ir, fields ?? []),
        catch: (cause) =>
            options.error({
                kind: "InvalidRequest",
                message: cause instanceof Error ? cause.message : "Query input schema compilation failed.",
            }),
    });
    const inputs = yield* Schema.decodeUnknownEffect(Schema.toEncoded(schema))(options.inputs ?? {}).pipe(
        Effect.mapError(() =>
            options.error({ kind: "InvalidRequest", message: "Query inputs do not match their definition." })
        )
    );
    return queryExecutor({
        ...options,
        inputs: inputs as Record<string, unknown>,
        inputDefinitions: fields,
    });
});

export const executeQuery = Effect.fn("Query.execute")(function* <E>(
    document: QueryDocument,
    options: QueryExecutionOptions<E>
) {
    const executor = yield* prepareQuery(document, options);
    return yield* executor.run(document);
});
