import { o } from "./generated/builders.js";
import type { FieldDef, NamedTypeDef, TypeDef } from "./generated/types.js";

const field = (name: string, type: TypeDef): FieldDef => ({ name, displayName: name, type });
const ref = (name: string) => o.ref({ name });
const list = (name: string) => o.list({ elementType: ref(name) });
const optional = (type: TypeDef) => o.optional({ type });
const options = (...values: string[]) =>
    o.string({ constraint: o.StringConstraint.enum({ options: values.map((value) => ({ value })) }) });
const struct = (name: string, description: string, fields: FieldDef[]): NamedTypeDef => ({
    name,
    description,
    type: o.struct({ fields }),
});

/** Query extends the same subset fields without adding a wire-level wrapper. */
const subsetFields: FieldDef[] = [
    field("where", optional(ref("Expression"))),
    field("orderBy", optional(list("QueryOrder"))),
    field("page", optional(ref("QueryPage"))),
];

/** Expression tags own operator identity; these shared payloads own arity. */
export const queryExpressionVariants = [
    ...[
        "eq",
        "ne",
        "lt",
        "lte",
        "gt",
        "gte",
        "in",
        "contains",
        "like",
        "ilike",
        "add",
        "subtract",
        "multiply",
        "divide",
    ].map((name) => ({ name, type: ref("BinaryExpression") })),
    ...["and", "or", "concat", "coalesce"].map((name) => ({ name, type: ref("VariadicExpression") })),
    { name: "not", type: ref("NotExpression") },
    { name: "length", type: ref("LengthExpression") },
    { name: "cast", type: ref("CastExpression") },
    { name: "parse", type: ref("ParseExpression") },
    { name: "format", type: ref("FormatExpression") },
    { name: "case", type: ref("CaseExpression") },
    { name: "exists", type: ref("ExistsExpression") },
    { name: "count", type: ref("CountExpression") },
    ...["sum", "avg", "min", "max"].map((name) => ({ name, type: ref("AggregateExpression") })),
    { name: "percentile", type: ref("PercentileExpression") },
    { name: "timeBucket", type: ref("TimeBucketExpression") },
];

/** Aggregate expression variants: valid only in a grouped query's select and orderBy. */
export const aggregateExpressionKinds = ["count", "sum", "avg", "min", "max", "percentile"] as const;
/** Units of a time bucket. Units up to an hour are fixed durations from an origin; days and
 * longer follow the calendar in a time zone. */
export const timeBucketUnits = [
    "millisecond",
    "second",
    "minute",
    "hour",
    "day",
    "week",
    "month",
    "year",
] as const;

/** Portable grammar. Interpreters validate capabilities, types and binding scopes. */
export const castTargets = ["string", "integer", "double", "float", "boolean", "date", "timestamp"] as const;
export const queryTypes: NamedTypeDef[] = [
    struct("BinaryExpression", "Two operands for a top-level binary expression variant.", [
        field("left", ref("Expression")),
        field("right", ref("Expression")),
    ]),
    struct("VariadicExpression", "An ordered list of operands for a variadic expression variant.", [
        field("expressions", list("Expression")),
    ]),
    struct("NotExpression", "Negates a boolean expression, preserving evaluation uncertainty.", [
        field("expression", ref("Expression")),
    ]),
    struct(
        "LengthExpression",
        "The number of elements in a list or UTF-16 code units in a string; a missing value has length 0.",
        [field("expression", ref("Expression"))]
    ),
    struct(
        "CastExpression",
        "Convert a scalar in canonical form, rejecting invalid or out-of-range values.",
        [field("expression", ref("Expression")), field("target", options(...castTargets))]
    ),
    ...["Parse", "Format"].map((name) =>
        struct(
            name + "Expression",
            name === "Parse"
                ? "Interpret text using a numeric calendar format."
                : "Render a calendar value using an explicit numeric format.",
            [
                field("expression", ref("Expression")),
                field("type", options("date", "timestamp")),
                field("format", o.string()),
                field("timeZone", optional(o.string())),
            ]
        )
    ),
    struct("CaseBranch", "A condition and its scalar result; branches are tested in order.", [
        field("condition", ref("Expression")),
        field("result", ref("Expression")),
    ]),
    struct("CaseExpression", "Computes the first matching branch result, or the explicit else result.", [
        field("branches", list("CaseBranch")),
        field("else", ref("Expression")),
    ]),
    struct("ExistsExpression", "Whether a correlated query produces at least one result.", [
        field("query", ref("Query")),
        {
            ...field("flip", optional(o.boolean({}))),
            description:
                "A plan hint that never changes the result: true reads the related rows first, false reads the outer rows first. Omit it to let the planner choose.",
        },
    ]),
    struct(
        "CountExpression",
        "Counts a group's input rows or, with an expression, its non-null (optionally distinct) values.",
        [
            field("expression", optional(ref("Expression"))),
            field("distinct", optional(o.boolean({}))),
            field("where", optional(ref("Expression"))),
        ]
    ),
    struct(
        "AggregateExpression",
        "Combines a group's non-null input values; where limits the input rows it reads.",
        [field("expression", ref("Expression")), field("where", optional(ref("Expression")))]
    ),
    struct("PercentileExpression", "The continuous percentile (0 to 1) of a group's non-null values.", [
        field("expression", ref("Expression")),
        field("fraction", o.double({})),
        field("where", optional(ref("Expression"))),
    ]),
    struct(
        "TimeBucketExpression",
        "The start of the bucket containing a timestamp: fixed units from origin, calendar units in timeZone.",
        [
            field("expression", ref("Expression")),
            field("unit", options(...timeBucketUnits)),
            field("step", optional(o.integer({}))),
            field("timeZone", optional(ref("Expression"))),
            field("origin", optional(ref("Expression"))),
        ]
    ),
    struct("QueryGroupBy", "Groups a query's rows by named keys and binds each group's keys.", [
        field("binding", o.string({})),
        field("keys", o.list({ elementType: ref("QueryFieldSelection") })),
    ]),
    struct("QuerySource", "A logical object source, resolved by an execution binding rather than raw SQL.", [
        field("ontology", optional(o.string({}))),
        field("objectType", optional(o.string({}))),
        field("related", optional(ref("RelatedExpression"))),
    ]),
    struct("QueryFrom", "Introduces a source with an explicit lexical row binding.", [
        field("source", ref("QuerySource")),
        field("binding", o.string({})),
    ]),
    struct("QueryOrder", "Orders by an expression with explicit nullish placement when requested.", [
        field("expression", ref("Expression")),
        field("direction", optional(options("asc", "desc"))),
        field("nulls", optional(options("first", "last"))),
    ]),
    struct(
        "QueryCursor",
        "An exclusive boundary in the complete order, with source primary-key tie-breaking.",
        [field("values", o.list({ elementType: o.unknown({}) })), field("key", o.unknown({}))]
    ),
    struct("QueryPage", "A result window; correlated child windows apply independently per parent.", [
        field("limit", optional(o.integer({}))),
        field("offset", optional(o.integer({}))),
        field("after", optional(ref("QueryCursor"))),
    ]),
    struct(
        "Subset",
        "Filter, order and window over a supplied source; no arbitrary result projection.",
        subsetFields
    ),
    struct("QueryFieldSelection", "Selects a named value; entity uses require source-preserving identity.", [
        field("name", o.string({})),
        field("expression", ref("Expression")),
    ]),
    struct("QuerySubSelection", "Selects a nested correlated query with explicit result cardinality.", [
        field("name", o.string({})),
        field("query", ref("Query")),
        field("cardinality", options("one", "many")),
    ]),
    struct("SelectCaseBranch", "A condition and its selection group; branches are tested in order.", [
        field("condition", ref("Expression")),
        field("select", list("QuerySelection")),
    ]),
    struct("SelectCaseSelection", "Includes the first matching selection group, or else; groups can nest.", [
        field("branches", list("SelectCaseBranch")),
        field("else", optional(list("QuerySelection"))),
    ]),
    {
        name: "QuerySelection",
        description: "Named values, hierarchical queries and conditional inline selection groups.",
        type: o.union({
            variants: [
                { name: "field", type: ref("QueryFieldSelection") },
                { name: "sub", type: ref("QuerySubSelection") },
                { name: "selectCase", type: ref("SelectCaseSelection") },
            ],
        }),
    },
    struct("Query", "A finite query; nested reads may capture ancestor row bindings.", [
        field("from", ref("QueryFrom")),
        ...subsetFields,
        field("groupBy", optional(ref("QueryGroupBy"))),
        field("accuracy", optional(options("exact", "approximate"))),
        field("select", list("QuerySelection")),
    ]),
    struct("QueryDocument", "A multi-root selection without a mandatory starting object type.", [
        field("inputs", optional(list("FieldDef"))),
        field("select", list("QuerySelection")),
    ]),
];
