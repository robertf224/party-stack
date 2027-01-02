import {
    analyzeRecord,
    compileRecord,
    directInputPath,
    inputPath,
    recordExpression,
    valueChecks,
} from "@party-stack/ontology-spec";
import { compileEffectSchemas } from "@party-stack/ontology-spec/effect";
import { Schema } from "effect";
import { encodeValue } from "../storage/values.js";
import type {
    ActionParameterDef,
    Expression,
    RecordExpression,
    OntologyIR,
    PropertyDef,
    TypeDef,
} from "@party-stack/ontology-spec";

export type Values = Record<string, unknown>;
type Field = PropertyDef | ActionParameterDef;
export const same = (left: unknown, right: unknown) => encodeValue(left) === encodeValue(right);

export function named<A extends { name: string; id?: string }>(fields: readonly A[], scope: string) {
    const ids = new Map<string, A>();
    const names = new Map<string, A>();
    for (const f of fields) {
        const id = f.id ?? f.name;
        if (!id || !f.name || ids.has(id) || names.has(f.name))
            throw new TypeError(`Ambiguous identity in ${scope}: ${f.name}.`);
        ids.set(id, f);
        names.set(f.name, f);
    }
    return { ids, names };
}

export function requireKeys(map: ReadonlyMap<string, unknown>, keys: readonly string[], scope: string) {
    for (const key of keys) if (!map.has(key)) throw new TypeError(`Unknown ${scope} "${key}".`);
}

/** Named references have meaning in a particular definition. Avoid auto-carrying
 * an unchanged spelling through a changed referenced value or object identity. */
export function typeIdentity(ir: OntologyIR, value: TypeDef, seen = new Set<string>()): unknown {
    const visit = (type: TypeDef) => typeIdentity(ir, type, seen);
    // Diagnostic text and codes affect the report, not which values
    // can be carried forward without a migration.
    const tests = valueChecks(value)?.map(({ test }) => test);
    const checks = tests?.length ? { checks: tests } : {};
    switch (value.kind) {
        case "reference": {
            const named = ir.types.find((t) => t.name === value.value.name);
            if (!named) throw new TypeError(`Unresolved type ${value.value.name}.`);
            const id = named.id ?? named.name;
            return {
                ref: id,
                ...(!seen.has("type:" + id) && {
                    type: typeIdentity(ir, named.type, new Set([...seen, "type:" + id])),
                }),
            };
        }
        case "objectReference": {
            const object = ir.objectTypes.find((t) => t.name === value.value.objectType);
            if (!object) throw new TypeError("Unresolved object reference.");
            const id = object.id ?? object.name;
            const key = object.properties.find((p) => p.name === object.primaryKey);
            if (!key) throw new TypeError("Unresolved primary key.");
            return {
                object: id,
                ...(!seen.has("object:" + id) && {
                    key: typeIdentity(ir, key.type, new Set([...seen, "object:" + id])),
                }),
            };
        }
        case "struct":
            return {
                ...checks,
                struct: value.value.fields
                    .map((f) => [f.name, visit(f.type)] as const)
                    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
            };
        case "stream":
        case "list":
            return { [value.kind]: { ...checks, elementType: visit(value.value.elementType) } };
        case "optional":
        case "encrypted":
            return { kind: value.kind, type: visit(value.value.type) };
        case "map":
            return { ...checks, map: [visit(value.value.keyType), visit(value.value.valueType)] };
        case "result":
            return { result: [visit(value.value.okType), visit(value.value.errType)] };
        case "union":
            return { ...checks, union: value.value.variants.map((v) => [v.name, visit(v.type)]) };
        case "string":
            return { string: checks.checks };
        default:
            return "checks" in value.value ? { kind: value.kind, value: checks } : value;
    }
}
export const sameType = (before: OntologyIR, after: OntologyIR, a: TypeDef, b: TypeDef) =>
    same(typeIdentity(before, a), typeIdentity(after, b));

export interface FieldPlan {
    readonly expressions: ReadonlyMap<string, Expression>;
    /** Source field to target field. A computed or ambiguous value has no path. */
    readonly paths: ReadonlyMap<string, string>;
    readonly forward: (input: Values) => Values;
    readonly backward?: (input: Values) => Values;
    readonly rewrites: boolean;
}

export function compileFields(options: {
    before: OntologyIR;
    after: OntologyIR;
    scope: string;
    source: readonly Field[];
    target: readonly Field[];
    projection?: RecordExpression;
}): FieldPlan {
    const { before, after, scope, source, target, projection: explicit } = options;
    const old = named(source, scope),
        next = named(target, scope);
    const expressions = new Map<string, Expression>();
    if (explicit !== undefined) {
        if (explicit.kind !== "struct") throw new TypeError("Expected a record projection.");
        for (const { name, value } of explicit.value.fields) {
            if (expressions.has(name)) throw new TypeError("Duplicate field " + scope + "." + name);
            expressions.set(name, value);
        }
        requireKeys(next.names, [...expressions.keys()], "field of " + scope);
    }
    const paths = new Map<string, string>();
    const ambiguous = new Set<string>();
    let rewrites = false;
    for (const field of target) {
        const previous = old.ids.get(field.id ?? field.name);
        let expr = expressions.get(field.name);
        if (!explicit && previous) {
            if (!sameType(before, after, previous.type, field.type))
                throw new TypeError(scope + "." + field.name + " needs an explicit conversion.");
            expr = inputPath(previous.name);
        }
        if (!expr) {
            if (!explicit && old.names.has(field.name))
                throw new TypeError(scope + "." + field.name + " has a different identity.");
            if (field.type.kind === "optional" || ("defaultValue" in field && field.defaultValue)) continue;
            throw new TypeError("Missing value for " + scope + "." + field.name + ".");
        }
        expressions.set(field.name, expr);
        const path = directInputPath(expr);
        const input = path?.length === 1 ? old.names.get(path[0]!) : undefined;
        if (input && sameType(before, after, input.type, field.type)) {
            if (paths.has(input.name)) ambiguous.add(input.name);
            paths.set(input.name, field.name);
            rewrites ||= input.name !== field.name;
        } else rewrites = true;
    }
    const projection = recordExpression(Object.fromEntries(expressions));
    const { issues, types } = analyzeRecord(before, source, projection);
    if (issues.length) throw new TypeError(`${scope}: ${issues[0]!.message}`);
    if (explicit)
        for (const name of expressions.keys()) {
            const field = next.names.get(name)!;
            const expr = expressions.get(name)!;
            if (expr.kind === "literal") {
                // Reject impossible defaults even for an empty store.
                const schema = compileEffectSchemas(after).struct([field]);
                Schema.decodeUnknownSync(Schema.toEncoded(schema))({ [name]: expr.value.value });
                continue;
            }
            const inferred = types.get(name);
            const unwrap = (type: TypeDef) => (type.kind === "optional" ? type.value.type.kind : type.kind);
            if (
                inferred &&
                !sameType(before, after, inferred, field.type) &&
                ![unwrap(inferred), unwrap(field.type)].some((kind) =>
                    ["unknown", "reference", "objectReference"].includes(kind)
                ) &&
                unwrap(inferred) !== unwrap(field.type)
            )
                throw new TypeError(`Incompatible conversion for ${scope}.${name}.`);
        }
    const forward = compileRecord(projection);
    const consumed = forward.inputs;
    for (const f of source) {
        if (consumed.has(f.name)) continue;
        if (!explicit)
            throw new TypeError(scope + "." + f.name + " would be discarded. Supply an explicit projection.");
        rewrites = true;
    }
    for (const key of ambiguous) paths.delete(key);
    const backward =
        paths.size === source.length
            ? compileRecord(
                  recordExpression(
                      Object.fromEntries([...paths].map(([old, name]) => [old, inputPath(name)]))
                  )
              )
            : undefined;
    return { expressions, paths, forward, backward, rewrites };
}
