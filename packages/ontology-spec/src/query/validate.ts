import { TypeDef as Type } from "../ir/generated/builders.js";
import { castTargets } from "../ir/query-schema.js";
import { validByteRange, type ByteRange } from "../slice.js";
import { validEgressSlot } from "../utils/handleTypes.js";
import { isRelatedFromForeignKeySource, resolveRelatedLink } from "../utils/links.js";
import { bindLookupScope, resolveLookupReference, type LookupScope } from "../utils/lookup.js";
import { supportsCast } from "./conversions.js";
import { regex } from "./regex.js";
import { resolveQuerySource } from "./sources.js";
import type {
    Expression,
    FieldDef,
    ObjectTypeDef,
    OntologyIR,
    Query,
    QueryDocument,
    QuerySelection,
    Subset,
    TypeDef,
} from "../ir/generated/types.js";
import type { ValidationIssue } from "../utils/validation.js";
import type { ObjectQuerySource } from "./ir.js";

type Path = (string | number)[];
type Scope = Map<string, TypeDef>;
export interface QueryValidationOptions {
    mode?: "projection" | "entity" | "pin";
    sources?: Readonly<Record<string, OntologyIR>>;
    inputs?: readonly FieldDef[];
    /** Collect lexical dependencies without sending unrelated values to an external reader. */
    onInput?: (name: string) => void;
    /** Schema-free table sources still validate names, lexical scope and query structure. */
    untypedSources?: ReadonlySet<string>;
    untypedContext?: boolean;
    maxNodes?: number;
    maxDepth?: number;
    /** The analyzed Ontology's object types by name (the first of each name), for a caller that
     * analyzes many documents against one Ontology. */
    objectTypes?: ReadonlyMap<string, ObjectTypeDef>;
}
/** A field grant names the original property, never a computed alias. */
export function selectedProperty(expression: Expression): { binding: string; property: string } | undefined {
    return expression.kind === "getAt" &&
        expression.value.source.kind === "localReference" &&
        expression.value.path.length === 1
        ? { binding: expression.value.source.value.name, property: expression.value.path[0]! }
        : undefined;
}

/** Declarations shared only by expressions belonging to a single action. */
export interface ActionInputs {
    readonly locals?: LookupScope;
    readonly fields: readonly FieldDef[];
    readonly inputTypes: ReadonlyMap<string, TypeDef>;
    readonly valueTypes: ReadonlyMap<string, TypeDef>;
    readonly expanded: Map<ObjectTypeDef, TypeDef>;
}

/** Shared semantic analysis; action validation additionally permits clock/random
 * expressions. Kept internal to spec; public query validation stays query-only. */
export function analyzeQueryDocument(
    ir: OntologyIR,
    document: QueryDocument,
    options: QueryValidationOptions & { execution?: "action"; assignment?: boolean } = {},
    actionInputs?: ActionInputs
) {
    const issues: ValidationIssue[] = [];
    const expressionTypes = new WeakMap<Expression, TypeDef>();
    let visited = 0;
    const maxNodes = options.maxNodes ?? 10_000;
    const maxDepth = options.maxDepth ?? 64;
    const issue = (message: string, path: Path) => {
        if (issues.length < 100) issues.push({ message, path });
    };
    const admit = (path: Path) => {
        if (++visited > maxNodes || path.length > maxDepth) {
            if (issues.length === 0) issue("Query exceeds its expression/depth budget.", path);
            return false;
        }
        return true;
    };
    const types = actionInputs?.valueTypes ?? new Map(ir.types.map((t) => [t.name, t.type]));
    const unknown = Type.unknown({});
    const boolean = Type.boolean({});
    const resolve = (type: TypeDef, seen = new Set<string>()): TypeDef => {
        if (type.kind === "optional") return resolve(type.value.type, seen);
        if (type.kind !== "reference") return type;
        if (seen.has(type.value.name)) return unknown;
        const found = types.get(type.value.name);
        return found ? resolve(found, new Set([...seen, type.value.name])) : unknown;
    };
    const objectType = (name: string, source = ir) =>
        source === ir && options.objectTypes
            ? options.objectTypes.get(name)
            : source.objectTypes.find((t) => t.name === name);
    const entities = new WeakMap<object, { object: ObjectTypeDef; ir: OntologyIR }>();
    const objectValue = (object: ObjectTypeDef, source = ir): TypeDef => {
        const expand = (t: TypeDef, seen = new Set<string>()): TypeDef => {
            if (t.kind === "reference") {
                if (seen.has(t.value.name)) return unknown;
                const found = source.types.find((d) => d.name === t.value.name);
                return found ? expand(found.type, new Set([...seen, t.value.name])) : unknown;
            }
            if (t.kind === "optional") return Type.optional({ type: expand(t.value.type, seen) });
            if (t.kind === "list") return Type.list({ elementType: expand(t.value.elementType, seen) });
            if (t.kind === "struct")
                return Type.struct({
                    fields: t.value.fields.map((f) => ({ ...f, type: expand(f.type, seen) })),
                });
            return t;
        };
        const expanded = source === ir ? actionInputs?.expanded : undefined;
        const value =
            expanded?.get(object) ??
            Type.struct({ fields: object.properties.map((f) => ({ ...f, type: expand(f.type) })) });
        expanded?.set(object, value);
        entities.set(value, { object, ir: source });
        return value;
    };
    const fields = actionInputs?.fields ?? options.inputs ?? document.inputs ?? [];
    const inputs = actionInputs?.inputTypes ?? new Map(fields.map((f) => [f.name, f.type]));
    const actionAssignment = actionInputs && options.execution === "action" && options.assignment;
    // MAP bindings over input/context reference lists, as runtime LOOKUP resolves them.
    const lookupScopes = new WeakMap<Scope, LookupScope>();
    const at = (type: TypeDef, path: readonly string[]): TypeDef | undefined => {
        let value = type;
        for (const key of path) {
            const t = resolve(value);
            if (t.kind === "unknown" && options.untypedSources) return unknown;
            if (t.kind !== "struct") return undefined;
            const field = t.value.fields.find((f) => f.name === key);
            if (!field) return undefined;
            value = field.type;
        }
        return value;
    };
    // Scalar operators see a reference's encoded primary key. Keep the
    // target itself for lookup, edits and comparisons between references.
    const identity = (type: TypeDef, seen = new Set<string>()): TypeDef => {
        const resolved = resolve(type);
        if (resolved.kind !== "objectReference") return resolved;
        if (seen.has(resolved.value.objectType)) return unknown;
        const object = objectType(resolved.value.objectType);
        const key = object?.properties.find((p) => p.name === object.primaryKey)?.type;
        return key ? identity(key, new Set([...seen, resolved.value.objectType])) : unknown;
    };
    // Numeric literals and arithmetic have type double. Remember expressions
    // known to be integral so that a list index can use e.g. offset + 1.
    const integral = new WeakSet<Expression>();
    const isIndex = (e: Expression, type: TypeDef) =>
        e.kind === "literal"
            ? Number.isSafeInteger(e.value.value)
            : integral.has(e) || ["integer", "unknown"].includes(identity(type).kind);
    const isNumeric = (type: TypeDef) =>
        ["integer", "float", "double", "unknown"].includes(identity(type).kind);
    const same = (a: TypeDef, b: TypeDef): boolean => {
        const left = resolve(a),
            right = resolve(b);
        if (left.kind === "objectReference" && right.kind === "objectReference")
            return left.value.objectType === right.value.objectType;
        if (left.kind === "list" && right.kind === "list")
            return same(left.value.elementType, right.value.elementType);
        const x = identity(a).kind,
            y = identity(b).kind;
        return x === "unknown" || y === "unknown" || x === y || (isNumeric(a) && isNumeric(b));
    };
    // Keep a reference's target only when every possible handle names it.
    const resultType = (values: TypeDef[], path: Path): TypeDef => {
        const first = values.find((t) => resolve(t).kind !== "unknown") ?? unknown;
        const type = resolve(first);
        if (type.kind === "egressReference")
            for (const value of values) {
                const other = resolve(value);
                if (other.kind === "egressReference" && other.value.egress !== type.value.egress) {
                    issue("Egress references must name the same binding.", path);
                    return unknown;
                }
            }
        if (type.kind === "ontologyReference")
            for (const value of values) {
                const other = resolve(value);
                if (other.kind === "ontologyReference" && other.value.ontology !== type.value.ontology)
                    return Type.ontologyReference();
            }
        return first;
    };
    const expect = (type: TypeDef, kind: string, path: Path) => {
        if (![kind, "unknown"].includes(identity(type).kind)) issue(`Expected a ${kind} expression.`, path);
    };
    const orderedKinds = ["string", "boolean", "integer", "float", "double", "date", "timestamp", "unknown"];
    /** While validating a grouped query's select and orderBy: the scope its aggregates read rows in. */
    let aggregation: Scope | undefined;
    function expression(e: Expression, scope: Scope, path: Path): TypeDef {
        if (!admit(path)) return unknown;
        const type = inferExpression(e, scope, path);
        expressionTypes.set(e, type);
        return type;
    }
    function inferExpression(e: Expression, scope: Scope, path: Path): TypeDef {
        const child = (value: Expression, key: string | number) =>
            expression(value, scope, [...path, "value", key]);
        switch (e.kind) {
            case "literal": {
                const value = e.value.value;
                // Dates and timestamps are Temporal values in memory; JSON carries them as tagged literals.
                const temporal =
                    typeof value === "object" && value !== null
                        ? (Reflect.get(value, Symbol.toStringTag) as unknown)
                        : undefined;
                return typeof value === "boolean"
                    ? boolean
                    : typeof value === "number"
                      ? Type.double({})
                      : typeof value === "string"
                        ? Type.string({})
                        : temporal === "Temporal.Instant"
                          ? Type.timestamp({})
                          : temporal === "Temporal.PlainDate"
                            ? Type.date({})
                            : Array.isArray(value)
                              ? Type.list({ elementType: unknown })
                              : unknown;
            }
            case "inputReference": {
                options.onInput?.(e.value.name);
                const type = inputs.get(e.value.name);
                if (!type) issue(`Unknown query input ${JSON.stringify(e.value.name)}.`, path);
                return type ?? unknown;
            }
            case "user":
                if (!ir.user) issue("Declare user on the ontology before using user().", path);
                return ir.user ?? unknown;
            case "contextReference": {
                if (e.value.name === "user") {
                    issue("Read the authenticated caller with user().", path);
                    return unknown;
                }
                if (options.untypedContext) return unknown;
                const type = ir.context?.type && at(ir.context.type, [e.value.name]);
                if (!type) issue(`Unknown context field ${JSON.stringify(e.value.name)}.`, path);
                return type ?? unknown;
            }
            case "localReference": {
                const type = scope.get(e.value.name);
                if (!type) issue(`Unknown lexical binding ${JSON.stringify(e.value.name)}.`, path);
                return type ?? unknown;
            }
            case "getAt": {
                const source = child(e.value.source, "source");
                const type = at(source, e.value.path);
                if (!type) issue(`Unknown structural property path ${JSON.stringify(e.value.path)}.`, path);
                return type ?? unknown;
            }
            case "lookup": {
                const source = resolve(child(e.value.reference, "reference"));
                if (source.kind !== "objectReference") {
                    issue("Object lookup requires an object reference.", path);
                    return unknown;
                }
                if (!resolveLookupReference(ir, e.value.reference, fields, lookupScopes.get(scope)))
                    issue(
                        "Lookup requires an input/context object-reference path or a MAP binding over one; use related for row relationships.",
                        path
                    );
                const object = objectType(source.value.objectType);
                if (!object) issue("Unknown lookup object type.", path);
                return object ? objectValue(object) : unknown;
            }
            case "related": {
                const sourceType = resolve(child(e.value.source, "source"));
                const entity = entities.get(sourceType);
                const owner = entity?.object;
                const link = owner && resolveRelatedLink(entity!.ir, owner.name, e.value.link);
                if (!owner || !link) {
                    issue("Unknown relationship or non-entity relationship source.", path);
                    return unknown;
                }
                const onSource = isRelatedFromForeignKeySource(link, owner.name, e.value.link);
                const target = objectType(
                    onSource ? link.target.objectType : link.source.objectType,
                    entity!.ir
                );
                return target
                    ? !onSource && link.cardinality === "many"
                        ? Type.list({ elementType: objectValue(target, entity!.ir) })
                        : Type.optional({ type: objectValue(target, entity!.ir) })
                    : unknown;
            }
            case "struct":
                return Type.struct({
                    fields: e.value.fields.map((f, i) => ({
                        name: f.name,
                        displayName: f.name,
                        type: expression(f.value, scope, [...path, "value", "fields", i, "value"]),
                    })),
                });
            case "map": {
                const source = resolve(child(e.value.source, "source"));
                if (source.kind !== "list" && !(source.kind === "unknown" && options.untypedSources)) {
                    issue("Map source must be a list.", path);
                }
                if (!e.value.binding || scope.has(e.value.binding))
                    issue("Map binding is empty or shadows an existing lexical binding.", path);
                const body: Scope = new Map([
                    ...scope,
                    [e.value.binding, source.kind === "list" ? source.value.elementType : unknown],
                ]);
                lookupScopes.set(body, bindLookupScope(ir, e.value, fields, lookupScopes.get(scope)));
                return Type.list({ elementType: expression(e.value.body, body, [...path, "value", "body"]) });
            }
            case "subscribe":
                if (!actionAssignment) issue("Only action assignments can create subscriptions.", path);
                expression(e.value.expression, scope, [...path, "value", "expression"]);
                return Type.subscription();
            case "deriveEgress":
                if (!actionAssignment) issue("Only action assignments can derive egress references.", path);
                if (
                    !validEgressSlot(e.value.egress) ||
                    Object.keys(e.value).some((key) => key !== "egress")
                ) {
                    issue("Expected only an egress binding name.", path);
                    return unknown;
                }
                return Type.egressReference(e.value.egress);
            case "createOntology":
                if (!actionAssignment)
                    issue("Only action assignments can allocate ontology references.", path);
                if (!e.value.ontology || e.value.ontology.trim() !== e.value.ontology)
                    issue("Expected a stable target ontology ID.", path);
                if (
                    e.value.instance !== undefined &&
                    (!Number.isSafeInteger(e.value.instance) || e.value.instance < 0 || !e.value.inputs)
                )
                    issue("Expected a module instance number and its inputs.", path);
                if (e.value.inputs) {
                    if (e.value.inputs.kind !== "struct") issue("Expected named instance inputs.", path);
                    child(e.value.inputs, "inputs");
                }
                return Type.ontologyReference({ ontology: e.value.ontology });
            case "uuid":
            case "now":
                if (options.execution === "action")
                    return e.kind === "uuid" ? Type.string({}) : Type.timestamp({});
                issue("Clock and random expressions are not permitted in query plans.", path);
                return unknown;
            case "exists":
                if (options.execution === "action") {
                    issue("EXISTS is not supported in action expressions yet.", path);
                    return boolean;
                }
                if (e.value.query.groupBy)
                    issue("EXISTS over a grouped query is not supported.", [...path, "value", "query"]);
                query(e.value.query, scope, [...path, "value", "query"]);
                return boolean;
            case "not":
                expect(child(e.value.expression, "expression"), "boolean", path);
                return boolean;
            case "cast": {
                const source = child(e.value.expression, "expression");
                const target = e.value.target;
                if (!castTargets.includes(target)) {
                    issue("Unknown cast target.", path);
                    return unknown;
                }
                const kind = identity(source).kind;
                if (!supportsCast(kind, target)) issue("Cannot cast " + kind + " to " + target + ".", path);
                const type = Type[target]();
                return source.kind === "optional" ? Type.optional(type) : type;
            }
            case "metadata": {
                if (options.execution === "action")
                    issue(
                        "Read attachment metadata in a query or an attachment check before the atomic edit.",
                        path
                    );
                const file = identity(child(e.value.expression, "expression"));
                if (file.kind !== "attachment") issue("metadata requires an attachment.", path);
                const { field } = e.value;
                return Type.optional(
                    field === "name" || field === "type"
                        ? Type.string({})
                        : field === "size"
                          ? Type.double({})
                          : Type.integer({})
                );
            }
            case "length": {
                const value = identity(child(e.value.expression, "expression"));
                if (!["list", "string", "unknown"].includes(value.kind))
                    issue("LENGTH requires a list or string operand.", path);
                return Type.integer({});
            }
            case "and":
            case "or":
                e.value.expressions.forEach((v, i) =>
                    expect(expression(v, scope, [...path, "value", "expressions", i]), "boolean", path)
                );
                return boolean;
            case "case": {
                const results = [child(e.value.else, "else")];
                e.value.branches.forEach((b, i) => {
                    expect(
                        expression(b.condition, scope, [...path, "value", "branches", i, "condition"]),
                        "boolean",
                        path
                    );
                    results.push(expression(b.result, scope, [...path, "value", "branches", i, "result"]));
                });
                if (results.some((t) => !same(results[0]!, t)))
                    issue("CASE results have incompatible types.", path);
                return resultType(results, path);
            }
            case "concat":
            case "coalesce": {
                const values = e.value.expressions.map((v, i) =>
                    expression(v, scope, [...path, "value", "expressions", i])
                );
                if (!values.length) issue("This expression requires at least one operand.", path);
                if (e.kind === "concat") values.forEach((v) => expect(v, "string", path));
                else if (values.some((v) => !same(values[0]!, v)))
                    issue("COALESCE operands have incompatible types.", path);
                return e.kind === "concat" ? Type.string({}) : resultType(values, path);
            }
            case "count":
            case "sum":
            case "avg":
            case "min":
            case "max":
            case "percentile": {
                const rows = aggregation;
                if (!rows) {
                    issue("Aggregates are allowed only in a grouped query's select and orderBy.", path);
                    return e.kind === "count" ? Type.integer({}) : unknown;
                }
                // Aggregate arguments read the group's input rows, and cannot nest aggregates.
                aggregation = undefined;
                try {
                    const argument = (value: Expression, key: string) =>
                        expression(value, rows, [...path, "value", key]);
                    if (e.value.where) expect(argument(e.value.where, "where"), "boolean", path);
                    if (e.kind === "count") {
                        if (e.value.expression) {
                            const value = identity(argument(e.value.expression, "expression"));
                            if (!orderedKinds.includes(value.kind))
                                issue("COUNT of an expression requires scalar values.", path);
                        } else if (e.value.distinct) issue("A distinct count requires an expression.", path);
                        return Type.integer({});
                    }
                    const value = resolve(argument(e.value.expression, "expression"));
                    if (e.kind === "min" || e.kind === "max") {
                        if (!orderedKinds.includes(identity(value).kind))
                            issue("MIN and MAX require ordered scalar values.", path);
                        return value;
                    }
                    if (!isNumeric(value)) issue("SUM, AVG and PERCENTILE require numeric values.", path);
                    if (e.kind === "percentile" && !(e.value.fraction >= 0 && e.value.fraction <= 1))
                        issue("A percentile fraction must be between 0 and 1.", path);
                    return Type.double({});
                } finally {
                    aggregation = rows;
                }
            }
            case "timeBucket": {
                const value = identity(child(e.value.expression, "expression"));
                const calendar = ["day", "week", "month", "year"].includes(e.value.unit);
                if (!["timestamp", "date", "unknown"].includes(value.kind))
                    issue("TIME_BUCKET requires a timestamp or date.", path);
                if (value.kind === "date" && !calendar)
                    issue("Date buckets require a unit of a day or longer.", path);
                if (e.value.step !== undefined && (!Number.isSafeInteger(e.value.step) || e.value.step < 1))
                    issue("A bucket step must be a positive integer.", path);
                if (e.value.timeZone) {
                    expect(child(e.value.timeZone, "timeZone"), "string", path);
                    if (!calendar) issue("A time zone applies only to units of a day or longer.", path);
                }
                if (e.value.origin) {
                    if (!["timestamp", "unknown"].includes(identity(child(e.value.origin, "origin")).kind))
                        issue("A bucket origin must be a timestamp.", path);
                    if (calendar) issue("An origin applies only to units of an hour or shorter.", path);
                }
                return value.kind === "date" ? Type.date({}) : Type.timestamp({});
            }
            default: {
                const left = resolve(child(e.value.left, "left"));
                const right = resolve(child(e.value.right, "right"));
                if (e.kind === "elementAt") {
                    if (!isIndex(e.value.right, right)) issue("elementAt requires an integer index.", path);
                    if (left.kind !== "list") {
                        if (left.kind !== "unknown") issue("elementAt requires a list.", path);
                        return unknown;
                    }
                    const item = left.value.elementType;
                    return item.kind === "optional" ? item : Type.optional(item);
                }
                if (e.kind === "in" || e.kind === "contains") {
                    const list = e.kind === "in" ? right : left;
                    const item = e.kind === "in" ? left : right;
                    if (list.kind !== "list" && list.kind !== "unknown")
                        issue("Membership requires a list operand.", path);
                    else if (list.kind === "list" && !same(list.value.elementType, item))
                        issue("Membership element types do not match.", path);
                } else if (e.kind === "matches") {
                    expect(left, "string", path);
                    const pattern = e.value.right;
                    try {
                        regex(pattern.kind === "literal" ? pattern.value.value : undefined);
                    } catch {
                        issue("matches requires a valid literal RE2 pattern up to 4096 characters.", path);
                    }
                } else if (e.kind === "like" || e.kind === "ilike") {
                    expect(left, "string", path);
                    expect(right, "string", path);
                } else if (["add", "subtract", "multiply", "divide"].includes(e.kind)) {
                    if (!isNumeric(left) || !isNumeric(right))
                        issue("Arithmetic requires numeric operands.", path);
                    else if (
                        e.kind !== "divide" &&
                        isIndex(e.value.left, left) &&
                        isIndex(e.value.right, right)
                    )
                        integral.add(e);
                    return Type.double({});
                } else {
                    if (
                        ["lt", "lte", "gt", "gte"].includes(e.kind) &&
                        [left, right].some(
                            (t) =>
                                ![
                                    "string",
                                    "boolean",
                                    "integer",
                                    "float",
                                    "double",
                                    "date",
                                    "timestamp",
                                    "unknown",
                                ].includes(identity(t).kind)
                        )
                    )
                        issue("Ordered comparisons require compatible scalar operands.", path);
                    if (!same(left, right)) issue("Comparison operands have incompatible types.", path);
                }
                return boolean;
            }
        }
    }
    function contentType(e: Expression, type: TypeDef) {
        if (resolve(type).kind === "attachment") return true;
        if (e.kind !== "struct" || e.value.fields.length !== 2) return false;
        const file = e.value.fields.find((f) => f.name === "attachment")?.value;
        const range = e.value.fields.find((f) => f.name === "range")?.value;
        if (
            !file ||
            resolve(expressionTypes.get(file) ?? unknown).kind !== "attachment" ||
            range?.kind !== "struct"
        )
            return false;
        const bounds: ByteRange = Object.fromEntries(
            range.value.fields.map((f) => [f.name, f.value.kind === "literal" ? f.value.value.value : NaN])
        );
        return (
            range.value.fields.every((f) => f.name === "offset" || f.name === "length") &&
            validByteRange(bounds)
        );
    }
    function selections(values: readonly QuerySelection[], scope: Scope, path: Path): Set<string> {
        const names = new Set<string>();
        values.forEach((s, index) => {
            const p = [...path, index];
            if (!admit(p)) return;
            let added: Set<string>;
            if (s.kind === "selectCase") {
                added = new Set();
                s.value.branches.forEach((branch, i) => {
                    expect(
                        expression(branch.condition, scope, [...p, "value", "branches", i, "condition"]),
                        "boolean",
                        p
                    );
                    for (const key of selections(branch.select, scope, [
                        ...p,
                        "value",
                        "branches",
                        i,
                        "select",
                    ]))
                        added.add(key);
                });
                for (const key of selections(s.value.else ?? [], scope, [...p, "value", "else"]))
                    added.add(key);
            } else {
                added = new Set([s.value.name]);
                if (!s.value.name || ["__proto__", "constructor", "prototype"].includes(s.value.name))
                    issue("Invalid selection name.", p);
                if (s.kind === "sub") query(s.value.query, scope, [...p, "value", "query"]);
                else {
                    const type = expression(s.value.expression, scope, [...p, "value", "expression"]);
                    if (s.value.ensureContent) {
                        if (options.mode === "entity")
                            issue("Authorization grants cannot request attachment bytes.", p);
                        if (!contentType(s.value.expression, type))
                            issue("Content requires an attachment or a literal byte slice.", p);
                    } else if (
                        options.mode === "entity" ||
                        (options.mode === "pin" && s.value.expression.kind !== "metadata")
                    ) {
                        const property = selectedProperty(s.value.expression);
                        if (
                            !property ||
                            property.property !== s.value.name ||
                            !entities.has(resolve(scope.get(property.binding) ?? unknown))
                        )
                            issue("Entity selections must preserve the source property name and binding.", p);
                    }
                }
            }
            for (const name of added) {
                if (names.has(name)) issue(`Duplicate selection name ${JSON.stringify(name)}.`, p);
                names.add(name);
            }
        });
        return names;
    }
    function subset(value: Subset, scope: Scope, path: Path) {
        if (value.where) expect(expression(value.where, scope, [...path, "where"]), "boolean", path);
        value.orderBy?.forEach((order, i) => {
            const type = resolve(expression(order.expression, scope, [...path, "orderBy", i, "expression"]));
            if (
                !["string", "integer", "double", "float", "boolean", "date", "timestamp", "unknown"].includes(
                    type.kind
                )
            )
                issue("Ordering requires scalar expressions.", [...path, "orderBy", i]);
        });
        for (const name of ["limit", "offset"] as const) {
            const n = value.page?.[name];
            if (n !== undefined && (!Number.isSafeInteger(n) || n < 0))
                issue("Query window values must be nonnegative safe integers.", [...path, "page", name]);
        }
        if (value.page?.after) {
            if (value.page.offset !== undefined)
                issue("Cursor and offset windows cannot be combined.", [...path, "page"]);
            if (value.page.after.values.length !== (value.orderBy?.length ?? 0))
                issue("Cursor values must match the explicit ordering.", [...path, "page", "after"]);
            if (!["string", "number"].includes(typeof value.page.after.key))
                issue("Cursor key must be a source primary key.", [...path, "page", "after", "key"]);
        }
    }
    /** A grouped query: where reads rows; keys define groups; select and orderBy read groups. */
    function grouped(
        value: Query & { groupBy: NonNullable<Query["groupBy"]> },
        rows: Scope,
        parent: Scope,
        path: Path
    ) {
        if (options.mode === "entity" || options.mode === "pin")
            issue("Grouped queries return no entities.", [...path, "groupBy"]);
        if (value.where) expect(expression(value.where, rows, [...path, "where"]), "boolean", path);
        const names = new Set<string>();
        const fields = value.groupBy.keys.map((key, i) => {
            const p = [...path, "groupBy", "keys", i];
            if (
                !key.name ||
                ["__proto__", "constructor", "prototype"].includes(key.name) ||
                names.has(key.name)
            )
                issue("Group keys need unique, valid names.", p);
            if (key.ensureContent) issue("Content is only available in selections.", p);
            names.add(key.name);
            const type = expression(key.expression, rows, [...p, "expression"]);
            if (!orderedKinds.includes(identity(type).kind)) issue("Group keys must be scalar values.", p);
            return { name: key.name, displayName: key.name, type };
        });
        const binding = value.groupBy.binding;
        if (!binding || rows.has(binding))
            issue("Group binding is empty or shadows another binding.", [...path, "groupBy", "binding"]);
        const groups: Scope = new Map(parent);
        groups.set(binding, Type.struct({ fields }));
        const lookupScope = lookupScopes.get(parent);
        if (lookupScope) lookupScopes.set(groups, lookupScope);
        if (value.page?.after)
            issue("Cursor windows are not supported on grouped queries.", [...path, "page", "after"]);
        aggregation = rows;
        try {
            subset(
                { orderBy: value.orderBy, page: value.page && { ...value.page, after: undefined } },
                groups,
                path
            );
            selections(value.select, groups, [...path, "select"]);
        } finally {
            aggregation = undefined;
        }
    }
    const querySources = new Map<string, ObjectQuerySource>();
    function query(value: Query, parent: Scope, path: Path) {
        const outer = aggregation;
        aggregation = undefined;
        try {
            checkedQuery(value, parent, path);
        } finally {
            aggregation = outer;
        }
    }
    function checkedQuery(value: Query, parent: Scope, path: Path) {
        if (!admit(path)) return;
        let resolved: ObjectQuerySource;
        try {
            resolved = resolveQuerySource(ir, value.from, querySources, options.sources).source;
        } catch (error) {
            issue(error instanceof Error ? error.message : "Invalid query source.", [
                ...path,
                "from",
                "source",
            ]);
            return;
        }
        const source = resolved.ontology ? options.sources?.[resolved.ontology] : ir;
        const object = source && objectType(resolved.objectType, source);
        const untyped = !resolved.ontology && options.untypedSources?.has(resolved.objectType);
        if (!object && !untyped) {
            issue("Unknown query source/object type.", [...path, "from"]);
            return;
        }
        if (!value.from.binding || parent.has(value.from.binding))
            issue("Query binding is empty or shadows an ancestor binding.", [...path, "from", "binding"]);
        const scope: Scope = new Map([
            ...parent,
            [value.from.binding, object ? objectValue(object, source) : unknown],
        ]);
        const lookupScope = lookupScopes.get(parent);
        if (lookupScope) {
            const rows = new Map(lookupScope);
            rows.delete(value.from.binding);
            lookupScopes.set(scope, rows);
        }
        const previous = querySources.get(value.from.binding);
        querySources.set(value.from.binding, resolved);
        if (value.groupBy) grouped({ ...value, groupBy: value.groupBy }, scope, parent, path);
        else {
            if (value.accuracy) issue("Accuracy applies only to grouped queries.", [...path, "accuracy"]);
            subset(value, scope, path);
            selections(value.select, scope, [...path, "select"]);
        }
        if (previous) querySources.set(value.from.binding, previous);
        else querySources.delete(value.from.binding);
    }
    if (inputs.size !== fields.length) issue("Duplicate query input name.", ["inputs"]);
    const root = new Map(actionInputs?.locals);
    if (actionInputs?.locals) lookupScopes.set(root, actionInputs.locals);
    selections(document.select, root, ["select"]);
    return { issues, expressionTypes };
}

export function validateQueryDocument(
    ir: OntologyIR,
    document: QueryDocument,
    options: QueryValidationOptions = {}
): ValidationIssue[] {
    return analyzeQueryDocument(ir, document, options).issues;
}
