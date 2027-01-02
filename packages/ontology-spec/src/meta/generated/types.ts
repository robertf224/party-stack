// Auto-generated file - do not edit manually

import * as v from "../../utils/values.js";

/** Two operands for a top-level binary expression variant. */
export type BinaryExpression = {
    left: Expression;
    right: Expression;
};

/** An ordered list of operands for a variadic expression variant. */
export type VariadicExpression = {
    expressions: Array<Expression>;
};

/** Negates a boolean expression, preserving evaluation uncertainty. */
export type NotExpression = {
    expression: Expression;
};

/** The number of elements in a list or UTF-16 code units in a string; a missing value has length 0. */
export type LengthExpression = {
    expression: Expression;
};

/** Convert a scalar in canonical form, rejecting invalid or out-of-range values. */
export type CastExpression = {
    expression: Expression;
    target: "string" | "integer" | "double" | "float" | "boolean" | "date" | "timestamp";
};

/** A condition and its scalar result; branches are tested in order. */
export type CaseBranch = {
    condition: Expression;
    result: Expression;
};

/** Computes the first matching branch result, or the explicit else result. */
export type CaseExpression = {
    branches: Array<CaseBranch>;
    else: Expression;
};

/** Whether a correlated query produces at least one result. */
export type ExistsExpression = {
    query: Query;
    /** A plan hint that never changes the result: true reads the related rows first, false reads the outer rows first. Omit it to let the planner choose. */
    flip?: boolean;
};

/** Counts a group's input rows or, with an expression, its non-null (optionally distinct) values. */
export type CountExpression = {
    expression?: Expression;
    distinct?: boolean;
    where?: Expression;
};

/** Combines a group's non-null input values; where limits the input rows it reads. */
export type AggregateExpression = {
    expression: Expression;
    where?: Expression;
};

/** The continuous percentile (0 to 1) of a group's non-null values. */
export type PercentileExpression = {
    expression: Expression;
    fraction: v.double;
    where?: Expression;
};

/** The start of the bucket containing a timestamp: fixed units from origin, calendar units in timeZone. */
export type TimeBucketExpression = {
    expression: Expression;
    unit: "millisecond" | "second" | "minute" | "hour" | "day" | "week" | "month" | "year";
    step?: v.integer;
    timeZone?: Expression;
    origin?: Expression;
};

/** Groups a query's rows by named keys and binds each group's keys. */
export type QueryGroupBy = {
    binding: string;
    keys: Array<QueryFieldSelection>;
};

/** A logical object source, resolved by an execution binding rather than raw SQL. */
export type QuerySource = {
    ontology?: string;
    objectType?: string;
    related?: RelatedExpression;
};

/** Introduces a source with an explicit lexical row binding. */
export type QueryFrom = {
    source: QuerySource;
    binding: string;
};

/** Orders by an expression with explicit nullish placement when requested. */
export type QueryOrder = {
    expression: Expression;
    direction?: "asc" | "desc";
    nulls?: "first" | "last";
};

/** An exclusive boundary in the complete order, with source primary-key tie-breaking. */
export type QueryCursor = {
    values: Array<unknown>;
    key: unknown;
};

/** A result window; correlated child windows apply independently per parent. */
export type QueryPage = {
    limit?: v.integer;
    offset?: v.integer;
    after?: QueryCursor;
};

/** Filter, order and window over a supplied source; no arbitrary result projection. */
export type Subset = {
    where?: Expression;
    orderBy?: Array<QueryOrder>;
    page?: QueryPage;
};

/** Selects a named value; entity uses require source-preserving identity. */
export type QueryFieldSelection = {
    name: string;
    expression: Expression;
    ensureContent?: boolean;
};

/** Selects a nested correlated query with explicit result cardinality. */
export type QuerySubSelection = {
    name: string;
    query: Query;
    cardinality: "one" | "many";
};

/** A condition and its selection group; branches are tested in order. */
export type SelectCaseBranch = {
    condition: Expression;
    select: Array<QuerySelection>;
};

/** Includes the first matching selection group, or else; groups can nest. */
export type SelectCaseSelection = {
    branches: Array<SelectCaseBranch>;
    else?: Array<QuerySelection>;
};

/** Named values, hierarchical queries and conditional inline selection groups. */
export type QuerySelection = v.Union<{
    field: QueryFieldSelection;
    sub: QuerySubSelection;
    selectCase: SelectCaseSelection;
}>;

/** A finite query; nested reads may capture ancestor row bindings. */
export type Query = {
    from: QueryFrom;
    where?: Expression;
    orderBy?: Array<QueryOrder>;
    page?: QueryPage;
    groupBy?: QueryGroupBy;
    accuracy?: "exact" | "approximate";
    select: Array<QuerySelection>;
};

/** A multi-root selection without a mandatory starting object type. */
export type QueryDocument = {
    inputs?: Array<FieldDef>;
    select: Array<QuerySelection>;
};

/** Additional request-scoped inputs. Durable work only inherits the authenticated user. */
export type ContextDef = {
    type?: TypeDef;
};

/** A server-bound action parameter, hidden from the public parameter contract. */
export type ActionParameterBinding = {
    parameter: string;
    expression: Expression;
};

/** Authorizes one action through a check, with optional bindings and additional mutator reads. */
export type ActionPolicy = {
    actionType: string;
    check: Expression;
    bind?: Array<ActionParameterBinding>;
    additionalObjects?: QueryDocument;
};

/** Authorizes one function and optional additional trusted implementation reads. */
export type FunctionPolicy = {
    function: string;
    check: Expression;
    additionalObjects?: QueryDocument;
};

/** One effective policy for an ontology view; grants are evaluated under its trusted context. */
export type PolicyDef = {
    objects: QueryDocument;
    actions?: Array<ActionPolicy>;
    functions?: Array<FunctionPolicy>;
};

/** A deterministic predicate and optional public validation diagnostics. */
export type Check = {
    test: Expression;
    code?: string;
    message?: string;
};

/** A renderer-independent icon name from @party-stack/icons. */
export type IconName =
    | "activity"
    | "add"
    | "airplane"
    | "alarm"
    | "alert"
    | "archive"
    | "arrow-down"
    | "arrow-left"
    | "arrow-right"
    | "arrow-up"
    | "attachment"
    | "award"
    | "bank"
    | "barcode"
    | "bell"
    | "book"
    | "bookmark"
    | "briefcase"
    | "bug"
    | "building"
    | "calculator"
    | "calendar"
    | "camera"
    | "chart-bar"
    | "chart-line"
    | "chart-pie"
    | "chat"
    | "check"
    | "check-circle"
    | "chevron-down"
    | "chevron-left"
    | "chevron-right"
    | "chevron-up"
    | "circle"
    | "clipboard"
    | "clock"
    | "cloud"
    | "code"
    | "compass"
    | "copy"
    | "credit-card"
    | "cube"
    | "database"
    | "delete"
    | "document"
    | "download"
    | "edit"
    | "email"
    | "error"
    | "eye"
    | "eye-off"
    | "filter"
    | "flag"
    | "folder"
    | "globe"
    | "grid"
    | "heart"
    | "help"
    | "history"
    | "home"
    | "image"
    | "info"
    | "key"
    | "layers"
    | "lightbulb"
    | "link"
    | "list"
    | "location"
    | "lock"
    | "lock-open"
    | "map"
    | "menu"
    | "microphone"
    | "minus"
    | "minus-circle"
    | "moon"
    | "more-horizontal"
    | "more-vertical"
    | "navigation"
    | "notification"
    | "package"
    | "pause"
    | "people"
    | "person"
    | "phone"
    | "pin"
    | "play"
    | "play-circle"
    | "plus-circle"
    | "printer"
    | "project"
    | "refresh"
    | "rocket"
    | "save"
    | "search"
    | "send"
    | "settings"
    | "share"
    | "shield"
    | "shopping-bag"
    | "shopping-cart"
    | "star"
    | "stop"
    | "sun"
    | "tag"
    | "ticket"
    | "tools"
    | "triangle"
    | "upload"
    | "video"
    | "warning"
    | "window"
    | "wrench"
    | "x"
    | "x-circle";

/** A portable icon descriptor with optional provider meta for lossless round trips. */
export type IconDescriptor = {
    /** Renderer-independent icon name. */
    name: IconName;
    /** Namespaced source-provider meta. */
    meta?: Record<string, unknown>;
};

export type Deprecation = {
    message: string;
};

/** A suggested value for a string. */
export type StringSuggestion = {
    value: string;
    label?: string;
};

/** A string type with optional constraints. */
export type StringTypeDef = {
    /** All predicates must hold. A value provides the input value, an action provides its parameters. */
    checks?: Array<Check>;
    suggestions?: Array<StringSuggestion>;
};

/** A boolean type. */
export type BooleanTypeDef = {
    /** All predicates must hold. A value provides the input value, an action provides its parameters. */
    checks?: Array<Check>;
};

/** A 32-bit integer type. */
export type IntegerTypeDef = {
    /** All predicates must hold. A value provides the input value, an action provides its parameters. */
    checks?: Array<Check>;
};

/** A 32-bit floating point type. */
export type FloatTypeDef = {
    /** All predicates must hold. A value provides the input value, an action provides its parameters. */
    checks?: Array<Check>;
};

/** A 64-bit floating point type. */
export type DoubleTypeDef = {
    /** All predicates must hold. A value provides the input value, an action provides its parameters. */
    checks?: Array<Check>;
};

/** A date type (no time component). */
export type DateTypeDef = {
    /** All predicates must hold. A value provides the input value, an action provides its parameters. */
    checks?: Array<Check>;
};

/** A timestamp type (instant in time). */
export type TimestampTypeDef = {
    /** All predicates must hold. A value provides the input value, an action provides its parameters. */
    checks?: Array<Check>;
};

/** A geographic point (lat/lon). */
export type GeopointTypeDef = {
    /** All predicates must hold. A value provides the input value, an action provides its parameters. */
    checks?: Array<Check>;
};

/** A subscription owned by the object property holding its handle. */
export type SubscriptionTypeDef = Record<never, never>;

/** An opaque type whose shape is not known at schema time. */
export type UnknownTypeDef = Record<never, never>;

/** A list/array type. */
export type ListTypeDef = {
    /** All predicates must hold. A value provides the input value, an action provides its parameters. */
    checks?: Array<Check>;
    /** The type of elements in the list. */
    elementType: TypeDef;
};

/** An ordered stream of function results, scoped to one invocation. */
export type StreamTypeDef = {
    /** The type of each item. */
    elementType: TypeDef;
};

/** A map/record type. */
export type MapTypeDef = {
    /** All predicates must hold. A value provides the input value, an action provides its parameters. */
    checks?: Array<Check>;
    /** The type of keys (must be string right now). */
    keyType: TypeDef;
    /** The type of values. */
    valueType: TypeDef;
};

/** Definition of a field in a struct. */
export type FieldDef = {
    /** The field name in code. */
    name: string;
    /** Human-readable name. */
    displayName: string;
    /** The field's type. */
    type: TypeDef;
    /** Optional description. */
    description?: string;
    deprecated?: Deprecation;
};

/** A struct type with named fields. */
export type StructTypeDef = {
    /** All predicates must hold. A value provides the input value, an action provides its parameters. */
    checks?: Array<Check>;
    fields: Array<FieldDef>;
};

/** Definition of a variant in a discriminated union. */
export type VariantDef = {
    /** The variant's discriminator value. */
    name: string;
    /** The variant's payload type. */
    type: TypeDef;
};

/** A discriminated union type. */
export type UnionTypeDef = {
    /** All predicates must hold. A value provides the input value, an action provides its parameters. */
    checks?: Array<Check>;
    variants: Array<VariantDef>;
};

/** Wraps a type to make it optional. */
export type OptionalTypeDef = {
    /** The wrapped type. */
    type: TypeDef;
};

/** A result type (ok or error). */
export type ResultTypeDef = {
    /** The type of the success value. */
    okType: TypeDef;
    /** The type of the error value. */
    errType: TypeDef;
};

/** An opaque encrypted-value handle whose plaintext is available only through explicit decryption. */
export type EncryptedTypeDef = {
    /** The type returned by an authorized decrypt operation. */
    type: TypeDef;
};

/** A reference to a named type. */
export type ReferenceTypeDef = {
    /** The name of the referenced type. */
    name: string;
};

/** A type definition. Can be a primitive, collection, struct, union, optional, result, or reference. */
export type TypeDef = v.Union<{
    string: StringTypeDef;
    boolean: BooleanTypeDef;
    integer: IntegerTypeDef;
    float: FloatTypeDef;
    double: DoubleTypeDef;
    date: DateTypeDef;
    timestamp: TimestampTypeDef;
    geopoint: GeopointTypeDef;
    list: ListTypeDef;
    stream: StreamTypeDef;
    map: MapTypeDef;
    struct: StructTypeDef;
    union: UnionTypeDef;
    optional: OptionalTypeDef;
    result: ResultTypeDef;
    encrypted: EncryptedTypeDef;
    reference: ReferenceTypeDef;
    attachment: AttachmentTypeDef;
    objectReference: ObjectReferenceTypeDef;
    ontologyReference: OntologyReferenceTypeDef;
    egressReference: EgressReferenceTypeDef;
    subscription: SubscriptionTypeDef;
    unknown: UnknownTypeDef;
}>;

/** A supported image media type. */
export type ImageMediaType =
    | "image/bmp"
    | "image/tiff"
    | "image/nitf"
    | "image/jp2"
    | "image/jpeg"
    | "image/png"
    | "image/gif"
    | "image/svg+xml"
    | "image/webp";

/** A file handle. Checks run against verified file metadata. */
export type AttachmentTypeDef = {
    /** All predicates must hold. A value provides the input value, an action provides its parameters. */
    checks?: Array<Check>;
    meta?: Record<string, unknown>;
};

/** A handle to the egress binding for the owning record. Credentials and destinations stay on the host. */
export type EgressReferenceTypeDef = {
    egress: string;
};

/** An opaque reference to an ontology instance within this deployment. */
export type OntologyReferenceTypeDef = {
    /** The logical ontology ID. Omit for a dynamic reference whose target is determined by the stored handle. */
    ontology?: string;
};

/** A reference to an ontology object type. */
export type ObjectReferenceTypeDef = {
    /** The referenced object type name. */
    objectType: string;
};

/** A property on an Object type. */
export type PropertyDef = {
    /** A stable identifier for this property, assigned by its provider: it survives renames. Defaults to its name. */
    id: string;
    /** The property's name. */
    name: string;
    /** Human-readable name. */
    displayName: string;
    /** The property's type. */
    type: TypeDef;
    /** Optional description. */
    description?: string;
    deprecated?: Deprecation;
};

/** Action types that manage an object's lifecycle. A missing operation may be unsupported. */
export type ObjectLifecycle = {
    create?: string;
    update?: string;
    delete?: string;
};

export type LinkTypeSideDef = {
    objectType: string;
    name: string;
    displayName: string;
};

/** The cardinality of a link from the source's perspective. */
export type LinkCardinality = "one" | "many";

/** A parameter of an Action type. */
export type ActionParameterDef = {
    /** A stable identifier within the action type. Defaults to the parameter name. */
    id: string;
    /** The parameter's name. */
    name: string;
    /** Human-readable name. */
    displayName: string;
    /** The parameter's type. */
    type: TypeDef;
    /** Optional description. */
    description?: string;
    deprecated?: Deprecation;
    /** The expression used when the caller does not provide a value. */
    defaultValue?: Expression;
};

/** Reads a named input from the root expression scope. */
export type InputReferenceExpression = {
    name: string;
};

/** Reads a named lexically scoped expression binding. */
export type LocalReferenceExpression = {
    name: string;
};

/** Reads a named value from the expression context. */
export type ContextReferenceExpression = {
    name: string;
};

/** Reads a structural path from a source expression. */
export type GetAtExpression = {
    source: Expression;
    path: Array<string>;
};

/** One immutable fact about a file. */
export type AttachmentField = "size" | "name" | "type" | "width" | "height";

/** Reads one fact about a readable attachment. */
export type MetadataExpression = {
    expression: Expression;
    field: AttachmentField;
};

/** Resolves an object reference to its ontology object. */
export type LookupExpression = {
    reference: Expression;
};

/** Reads a named ontology relationship from a source object. A to-one direction returns an optional object; a to-many direction returns a list of objects. Execution support depends on the expression context. */
export type RelatedExpression = {
    source: Expression;
    link: string;
};

/** A named field constructed by a struct expression. */
export type StructExpressionField = {
    name: string;
    value: Expression;
};

/** Constructs a struct value from field expressions. */
export type StructExpression = {
    fields: Array<StructExpressionField>;
};

/** Maps each element of a list to a new value. */
export type MapExpression = {
    source: Expression;
    binding: string;
    body: Expression;
};

/** Generates a UUID value. */
export type UuidExpression = Record<never, never>;

/** Allocate a reference and bind its inputs. Projections of the same module instance share an action-local allocation number. */
export type CreateOntologyExpression = {
    ontology: string;
    instance?: v.integer;
    inputs?: Expression;
};

/** Issue a fresh approval for a bound egress slot in an action assignment. */
export type DeriveEgressExpression = {
    egress: string;
};

/** Install a query subscription under the authenticated caller in an action. */
export type SubscribeExpression = {
    expression: Expression;
};

/** The authenticated account identifier in this ontology, or absent for anonymous access. */
export type UserExpression = Record<never, never>;

/** Returns the current timestamp. */
export type NowExpression = Record<never, never>;

/** A static literal value. */
export type LiteralExpression = {
    /** The literal value. */
    value: unknown;
};

/** An expression that resolves to a value. */
export type Expression = v.Union<{
    inputReference: InputReferenceExpression;
    contextReference: ContextReferenceExpression;
    localReference: LocalReferenceExpression;
    getAt: GetAtExpression;
    metadata: MetadataExpression;
    lookup: LookupExpression;
    related: RelatedExpression;
    struct: StructExpression;
    map: MapExpression;
    subscribe: SubscribeExpression;
    createOntology: CreateOntologyExpression;
    deriveEgress: DeriveEgressExpression;
    uuid: UuidExpression;
    user: UserExpression;
    now: NowExpression;
    literal: LiteralExpression;
    eq: BinaryExpression;
    ne: BinaryExpression;
    lt: BinaryExpression;
    lte: BinaryExpression;
    gt: BinaryExpression;
    gte: BinaryExpression;
    in: BinaryExpression;
    contains: BinaryExpression;
    elementAt: BinaryExpression;
    like: BinaryExpression;
    ilike: BinaryExpression;
    matches: BinaryExpression;
    add: BinaryExpression;
    subtract: BinaryExpression;
    multiply: BinaryExpression;
    divide: BinaryExpression;
    and: VariadicExpression;
    or: VariadicExpression;
    concat: VariadicExpression;
    coalesce: VariadicExpression;
    not: NotExpression;
    length: LengthExpression;
    cast: CastExpression;
    case: CaseExpression;
    exists: ExistsExpression;
    count: CountExpression;
    sum: AggregateExpression;
    avg: AggregateExpression;
    min: AggregateExpression;
    max: AggregateExpression;
    percentile: PercentileExpression;
    timeBucket: TimeBucketExpression;
}>;

/** Assigns an expression to a property path on an object written by an action. */
export type PropertyAssignment = {
    property: Array<string>;
    value: Expression;
};

/** Creates an object and assigns property values. */
export type CreateObjectEdit = {
    objectType: string;
    values: Array<PropertyAssignment>;
};

/** Updates a referenced object and assigns property values. */
export type UpdateObjectEdit = {
    object: InputReferenceExpression;
    values: Array<PropertyAssignment>;
};

/** Deletes a referenced object. */
export type DeleteObjectEdit = {
    object: InputReferenceExpression;
};

/** Evaluate the predicate once and execute the selected edits in the current transaction. */
export type ConditionalEdit = {
    condition: Expression;
    then: Array<ObjectEdit>;
    else: Array<ObjectEdit>;
};

/** Evaluate a list once and apply the body to each element in order. */
export type ForEachEdit = {
    source: Expression;
    binding: string;
    edits: Array<ObjectEdit>;
};

/** A mutation, conditional or iteration in an atomic program. */
export type ObjectEdit = v.Union<{
    createObject: CreateObjectEdit;
    updateObject: UpdateObjectEdit;
    deleteObject: DeleteObjectEdit;
    if: ConditionalEdit;
    forEach: ForEachEdit;
}>;

/** A single transaction, also usable as a durable program instruction or a replica prediction. */
export type AtomicProgram = {
    kind: "atomic";
    edits: Array<ObjectEdit>;
};

/** A parameter accepted by a function. */
export type FunctionParameterDef = {
    /** The function parameter's programmatic name. */
    name: string;
    /** Human-readable name. */
    displayName: string;
    type: TypeDef;
    /** Optional description. */
    description?: string;
    deprecated?: Deprecation;
};

/** Singleton descriptive and execution-contract metadata for one ontology view. */
export type Ontology = {
    id: string;
    ontologyId?: string;
    displayName?: string;
    description?: string;
    user?: TypeDef;
    context?: ContextDef;
    policy?: PolicyDef;
    release?: {
        id: string;
        generation: v.integer;
        predictions: Array<{
            actionTypeId: string;
            artifact: string;
        }>;
    };
};

/** A named type definition that can be referenced by other types. */
export type ValueType = {
    /** A stable identifier for this value type, assigned by its provider: it survives renames. Defaults to its name. */
    id: string;
    /** The type's name for use in code. */
    name: string;
    /** Distinguish checked SDK values by ontology ID and public type name. */
    nominal?: boolean;
    /** Optional documentation for the type. */
    description?: string;
    deprecated?: Deprecation;
    /** The type definition. */
    type: TypeDef;
};

/** An object type in the ontology. */
export type ObjectType = {
    /** A stable identifier for this object type, assigned by its provider: it survives renames. Defaults to its name. */
    id: string;
    /** The object type's programmatic name. */
    name: string;
    /** Human-readable name. */
    displayName: string;
    pluralDisplayName: string;
    /** The name of the property that serves as primary key. */
    primaryKey: string;
    /** The optional property name used as the human-readable title for an object. */
    title?: string;
    /** Optional portable icon descriptor. */
    icon?: IconDescriptor;
    /** Optional display color independent of the icon. */
    color?: string;
    /** The object's properties. */
    properties: Array<PropertyDef>;
    lifecycle?: ObjectLifecycle;
    /** Optional description. */
    description?: string;
    deprecated?: Deprecation;
};

/** A relationship between two object types. */
export type LinkType = {
    /** A stable identifier for this link type, assigned by its provider. Defaults to the source object type and `target.name`. */
    id: string;
    source: LinkTypeSideDef;
    target: LinkTypeSideDef;
    /** The foreign key on the source. */
    foreignKey: string;
    /** How many sources are linked to the target. */
    cardinality: "one" | "many";
};

/** An action type in the ontology. */
export type ActionType = {
    /** All predicates must hold. A value provides the input value, an action provides its parameters. */
    checks?: Array<Check>;
    /** A stable identifier for this action type, assigned by its provider: it survives renames. Defaults to its name. */
    id: string;
    /** Provider-specific metadata used to execute this action. */
    meta?: Record<string, unknown>;
    /** The object type's programmatic name. */
    name: string;
    /** Human-readable name. */
    displayName: string;
    /** Optional portable icon descriptor. */
    icon?: IconDescriptor;
    /** Optional display color independent of the icon. */
    color?: string;
    /** Parameters accepted by the action. */
    parameters: Array<ActionParameterDef>;
    /** Authoritative action result. Omission means void; optimistic execution has no result. */
    returnType?: TypeDef;
    /** Local transaction. Replicas can replay it unless an explicit prediction is supplied. */
    program?: AtomicProgram;
    /** A replica-only program. An authority never runs this program to commit a request. */
    prediction?: AtomicProgram;
    /** Optional description. */
    description?: string;
    deprecated?: Deprecation;
};

/** A runnable function in the ontology. */
export type Function = {
    /** A stable identifier for this function, assigned by its provider: it survives renames. Defaults to its name. */
    id: string;
    /** The function's programmatic name. */
    name: string;
    /** Human-readable name. */
    displayName: string;
    /** The function's parameters. */
    parameters: Array<FunctionParameterDef>;
    /** The function's return type. */
    returnType: TypeDef;
    /** Optional description. */
    description?: string;
    deprecated?: Deprecation;
};

export type Prediction = {
    id: string;
    program: AtomicProgram;
};

export type MetaOntologyContext = Record<string, unknown>;
export type MetaOntology = {
    context: MetaOntologyContext;
    objectTypes: {
        Ontology: {
            primaryKey: "id";
            properties: Ontology;
            readable: keyof Ontology;
        };
        ValueType: {
            primaryKey: "name";
            properties: ValueType;
            readable: keyof ValueType;
        };
        ObjectType: {
            primaryKey: "name";
            properties: ObjectType;
            readable: keyof ObjectType;
        };
        LinkType: {
            primaryKey: "id";
            properties: LinkType;
            readable: keyof LinkType;
        };
        ActionType: {
            primaryKey: "name";
            properties: ActionType;
            readable: keyof ActionType;
        };
        Function: {
            primaryKey: "name";
            properties: Function;
            readable: keyof Function;
        };
        Prediction: {
            primaryKey: "id";
            properties: Prediction;
            readable: keyof Prediction;
        };
    };
    linkTypes: {
        LinkType: {
            source: { objectType: "ObjectType"; cardinality: "one" };
            target: { objectType: "ObjectType"; cardinality: "one" };
        };
        ObjectType: {
            outgoingLinkTypes: { objectType: "LinkType"; cardinality: "many" };
            incomingLinkTypes: { objectType: "LinkType"; cardinality: "many" };
        };
    };
    actionTypes: Record<never, never>;
    functions: Record<never, never>;
};
