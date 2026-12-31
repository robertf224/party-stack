// Auto-generated file - do not edit manually

import * as t from "./types.js";
function emptyVariant<K extends string, V>(kind: K) {
    function make(): { kind: K; value: Record<never, never> };
    function make<const A extends V>(value: A): { kind: K; value: A };
    function make(value?: V) {
        return { kind, value: value ?? {} };
    }
    return make;
}
function singleVariant<K extends string, F extends string, V extends Record<F, unknown>>(kind: K, field: F) {
    function make<const A extends V[F]>(value: A): { kind: K; value: Record<F, A> };
    function make<const A extends V>(value: A): { kind: K; value: A };
    function make(value: V | V[F]): { kind: K; value: unknown } {
        return {
            kind,
            value:
                value != null &&
                typeof value === "object" &&
                !Array.isArray(value) &&
                Object.hasOwn(value, field)
                    ? value
                    : { [field]: value },
        };
    }
    return make;
}

export type QuerySelection = t.QuerySelection;

export const QuerySelection = {
    field: <const Value extends Extract<t.QuerySelection, { kind: "field" }>["value"]>(value: Value) => ({
        kind: "field" as const,
        value,
    }),
    sub: <const Value extends Extract<t.QuerySelection, { kind: "sub" }>["value"]>(value: Value) => ({
        kind: "sub" as const,
        value,
    }),
    selectCase: <const Value extends Extract<t.QuerySelection, { kind: "selectCase" }>["value"]>(
        value: Value
    ) => ({ kind: "selectCase" as const, value }),
};

export type StringConstraint = t.StringConstraint;

export const StringConstraint = {
    enum: singleVariant<"enum", "options", Extract<t.StringConstraint, { kind: "enum" }>["value"]>(
        "enum",
        "options"
    ),
    regex: singleVariant<"regex", "regex", Extract<t.StringConstraint, { kind: "regex" }>["value"]>(
        "regex",
        "regex"
    ),
};

export type TypeDef = t.TypeDef;

export const TypeDef = {
    string: emptyVariant<"string", Extract<t.TypeDef, { kind: "string" }>["value"]>("string"),
    boolean: emptyVariant<"boolean", Extract<t.TypeDef, { kind: "boolean" }>["value"]>("boolean"),
    integer: emptyVariant<"integer", Extract<t.TypeDef, { kind: "integer" }>["value"]>("integer"),
    float: emptyVariant<"float", Extract<t.TypeDef, { kind: "float" }>["value"]>("float"),
    double: emptyVariant<"double", Extract<t.TypeDef, { kind: "double" }>["value"]>("double"),
    date: emptyVariant<"date", Extract<t.TypeDef, { kind: "date" }>["value"]>("date"),
    timestamp: emptyVariant<"timestamp", Extract<t.TypeDef, { kind: "timestamp" }>["value"]>("timestamp"),
    geopoint: emptyVariant<"geopoint", Extract<t.TypeDef, { kind: "geopoint" }>["value"]>("geopoint"),
    list: singleVariant<"list", "elementType", Extract<t.TypeDef, { kind: "list" }>["value"]>(
        "list",
        "elementType"
    ),
    stream: singleVariant<"stream", "elementType", Extract<t.TypeDef, { kind: "stream" }>["value"]>(
        "stream",
        "elementType"
    ),
    map: <const Value extends Extract<t.TypeDef, { kind: "map" }>["value"]>(value: Value) => ({
        kind: "map" as const,
        value,
    }),
    struct: singleVariant<"struct", "fields", Extract<t.TypeDef, { kind: "struct" }>["value"]>(
        "struct",
        "fields"
    ),
    union: singleVariant<"union", "variants", Extract<t.TypeDef, { kind: "union" }>["value"]>(
        "union",
        "variants"
    ),
    optional: singleVariant<"optional", "type", Extract<t.TypeDef, { kind: "optional" }>["value"]>(
        "optional",
        "type"
    ),
    result: <const Value extends Extract<t.TypeDef, { kind: "result" }>["value"]>(value: Value) => ({
        kind: "result" as const,
        value,
    }),
    encrypted: singleVariant<"encrypted", "type", Extract<t.TypeDef, { kind: "encrypted" }>["value"]>(
        "encrypted",
        "type"
    ),
    reference: singleVariant<"reference", "name", Extract<t.TypeDef, { kind: "reference" }>["value"]>(
        "reference",
        "name"
    ),
    attachment: emptyVariant<"attachment", Extract<t.TypeDef, { kind: "attachment" }>["value"]>("attachment"),
    objectReference: singleVariant<
        "objectReference",
        "objectType",
        Extract<t.TypeDef, { kind: "objectReference" }>["value"]
    >("objectReference", "objectType"),
    ontologyReference: emptyVariant<
        "ontologyReference",
        Extract<t.TypeDef, { kind: "ontologyReference" }>["value"]
    >("ontologyReference"),
    egressReference: singleVariant<
        "egressReference",
        "egress",
        Extract<t.TypeDef, { kind: "egressReference" }>["value"]
    >("egressReference", "egress"),
    subscription: emptyVariant<"subscription", Extract<t.TypeDef, { kind: "subscription" }>["value"]>(
        "subscription"
    ),
    unknown: emptyVariant<"unknown", Extract<t.TypeDef, { kind: "unknown" }>["value"]>("unknown"),
};

export type AttachmentContentConstraint = t.AttachmentContentConstraint;

export const AttachmentContentConstraint = {
    image: emptyVariant<"image", Extract<t.AttachmentContentConstraint, { kind: "image" }>["value"]>("image"),
};

export type Expression = t.Expression;

export const Expression = {
    inputReference: singleVariant<
        "inputReference",
        "name",
        Extract<t.Expression, { kind: "inputReference" }>["value"]
    >("inputReference", "name"),
    contextReference: singleVariant<
        "contextReference",
        "name",
        Extract<t.Expression, { kind: "contextReference" }>["value"]
    >("contextReference", "name"),
    localReference: singleVariant<
        "localReference",
        "name",
        Extract<t.Expression, { kind: "localReference" }>["value"]
    >("localReference", "name"),
    getAt: <const Value extends Extract<t.Expression, { kind: "getAt" }>["value"]>(value: Value) => ({
        kind: "getAt" as const,
        value,
    }),
    lookup: singleVariant<"lookup", "reference", Extract<t.Expression, { kind: "lookup" }>["value"]>(
        "lookup",
        "reference"
    ),
    related: <const Value extends Extract<t.Expression, { kind: "related" }>["value"]>(value: Value) => ({
        kind: "related" as const,
        value,
    }),
    struct: singleVariant<"struct", "fields", Extract<t.Expression, { kind: "struct" }>["value"]>(
        "struct",
        "fields"
    ),
    map: <const Value extends Extract<t.Expression, { kind: "map" }>["value"]>(value: Value) => ({
        kind: "map" as const,
        value,
    }),
    subscribe: singleVariant<
        "subscribe",
        "expression",
        Extract<t.Expression, { kind: "subscribe" }>["value"]
    >("subscribe", "expression"),
    createOntology: <const Value extends Extract<t.Expression, { kind: "createOntology" }>["value"]>(
        value: Value
    ) => ({ kind: "createOntology" as const, value }),
    deriveEgress: singleVariant<
        "deriveEgress",
        "egress",
        Extract<t.Expression, { kind: "deriveEgress" }>["value"]
    >("deriveEgress", "egress"),
    uuid: emptyVariant<"uuid", Extract<t.Expression, { kind: "uuid" }>["value"]>("uuid"),
    user: emptyVariant<"user", Extract<t.Expression, { kind: "user" }>["value"]>("user"),
    now: emptyVariant<"now", Extract<t.Expression, { kind: "now" }>["value"]>("now"),
    literal: <const Value extends Extract<t.Expression, { kind: "literal" }>["value"]>(value: Value) => ({
        kind: "literal" as const,
        value,
    }),
    eq: <const Value extends Extract<t.Expression, { kind: "eq" }>["value"]>(value: Value) => ({
        kind: "eq" as const,
        value,
    }),
    ne: <const Value extends Extract<t.Expression, { kind: "ne" }>["value"]>(value: Value) => ({
        kind: "ne" as const,
        value,
    }),
    lt: <const Value extends Extract<t.Expression, { kind: "lt" }>["value"]>(value: Value) => ({
        kind: "lt" as const,
        value,
    }),
    lte: <const Value extends Extract<t.Expression, { kind: "lte" }>["value"]>(value: Value) => ({
        kind: "lte" as const,
        value,
    }),
    gt: <const Value extends Extract<t.Expression, { kind: "gt" }>["value"]>(value: Value) => ({
        kind: "gt" as const,
        value,
    }),
    gte: <const Value extends Extract<t.Expression, { kind: "gte" }>["value"]>(value: Value) => ({
        kind: "gte" as const,
        value,
    }),
    in: <const Value extends Extract<t.Expression, { kind: "in" }>["value"]>(value: Value) => ({
        kind: "in" as const,
        value,
    }),
    contains: <const Value extends Extract<t.Expression, { kind: "contains" }>["value"]>(value: Value) => ({
        kind: "contains" as const,
        value,
    }),
    elementAt: <const Value extends Extract<t.Expression, { kind: "elementAt" }>["value"]>(value: Value) => ({
        kind: "elementAt" as const,
        value,
    }),
    like: <const Value extends Extract<t.Expression, { kind: "like" }>["value"]>(value: Value) => ({
        kind: "like" as const,
        value,
    }),
    ilike: <const Value extends Extract<t.Expression, { kind: "ilike" }>["value"]>(value: Value) => ({
        kind: "ilike" as const,
        value,
    }),
    add: <const Value extends Extract<t.Expression, { kind: "add" }>["value"]>(value: Value) => ({
        kind: "add" as const,
        value,
    }),
    subtract: <const Value extends Extract<t.Expression, { kind: "subtract" }>["value"]>(value: Value) => ({
        kind: "subtract" as const,
        value,
    }),
    multiply: <const Value extends Extract<t.Expression, { kind: "multiply" }>["value"]>(value: Value) => ({
        kind: "multiply" as const,
        value,
    }),
    divide: <const Value extends Extract<t.Expression, { kind: "divide" }>["value"]>(value: Value) => ({
        kind: "divide" as const,
        value,
    }),
    and: singleVariant<"and", "expressions", Extract<t.Expression, { kind: "and" }>["value"]>(
        "and",
        "expressions"
    ),
    or: singleVariant<"or", "expressions", Extract<t.Expression, { kind: "or" }>["value"]>(
        "or",
        "expressions"
    ),
    concat: singleVariant<"concat", "expressions", Extract<t.Expression, { kind: "concat" }>["value"]>(
        "concat",
        "expressions"
    ),
    coalesce: singleVariant<"coalesce", "expressions", Extract<t.Expression, { kind: "coalesce" }>["value"]>(
        "coalesce",
        "expressions"
    ),
    not: singleVariant<"not", "expression", Extract<t.Expression, { kind: "not" }>["value"]>(
        "not",
        "expression"
    ),
    length: singleVariant<"length", "expression", Extract<t.Expression, { kind: "length" }>["value"]>(
        "length",
        "expression"
    ),
    cast: <const Value extends Extract<t.Expression, { kind: "cast" }>["value"]>(value: Value) => ({
        kind: "cast" as const,
        value,
    }),
    case: <const Value extends Extract<t.Expression, { kind: "case" }>["value"]>(value: Value) => ({
        kind: "case" as const,
        value,
    }),
    exists: <const Value extends Extract<t.Expression, { kind: "exists" }>["value"]>(value: Value) => ({
        kind: "exists" as const,
        value,
    }),
    count: emptyVariant<"count", Extract<t.Expression, { kind: "count" }>["value"]>("count"),
    sum: <const Value extends Extract<t.Expression, { kind: "sum" }>["value"]>(value: Value) => ({
        kind: "sum" as const,
        value,
    }),
    avg: <const Value extends Extract<t.Expression, { kind: "avg" }>["value"]>(value: Value) => ({
        kind: "avg" as const,
        value,
    }),
    min: <const Value extends Extract<t.Expression, { kind: "min" }>["value"]>(value: Value) => ({
        kind: "min" as const,
        value,
    }),
    max: <const Value extends Extract<t.Expression, { kind: "max" }>["value"]>(value: Value) => ({
        kind: "max" as const,
        value,
    }),
    percentile: <const Value extends Extract<t.Expression, { kind: "percentile" }>["value"]>(
        value: Value
    ) => ({ kind: "percentile" as const, value }),
    timeBucket: <const Value extends Extract<t.Expression, { kind: "timeBucket" }>["value"]>(
        value: Value
    ) => ({ kind: "timeBucket" as const, value }),
};

export type ObjectEdit = t.ObjectEdit;

export const ObjectEdit = {
    createObject: <const Value extends Extract<t.ObjectEdit, { kind: "createObject" }>["value"]>(
        value: Value
    ) => ({ kind: "createObject" as const, value }),
    updateObject: <const Value extends Extract<t.ObjectEdit, { kind: "updateObject" }>["value"]>(
        value: Value
    ) => ({ kind: "updateObject" as const, value }),
    deleteObject: <const Value extends Extract<t.ObjectEdit, { kind: "deleteObject" }>["value"]>(
        value: Value
    ) => ({ kind: "deleteObject" as const, value }),
    if: <const Value extends Extract<t.ObjectEdit, { kind: "if" }>["value"]>(value: Value) => ({
        kind: "if" as const,
        value,
    }),
};
