import { IconNames } from "@party-stack/icons";
import { TypeDef as IRType, StringConstraint as IRStringConstraint } from "./generated/builders.js";
import { policyTypes } from "./policy-schema.js";
import { queryExpressionVariants, queryTypes } from "./query-schema.js";
import type { OntologyIR } from "./generated/types.js";

export default {
    types: [
        ...queryTypes,
        ...policyTypes,
        {
            name: "IconName",
            description: "A renderer-independent icon name from @party-stack/icons.",
            type: IRType.string({
                constraint: IRStringConstraint.enum({
                    options: IconNames.map((value) => ({ value })),
                }),
            }),
        },
        {
            name: "IconDescriptor",
            description: "A portable icon descriptor with optional provider meta for lossless round trips.",
            type: IRType.struct({
                fields: [
                    {
                        name: "name",
                        displayName: "Name",
                        type: IRType.reference({ name: "IconName" }),
                        description: "Renderer-independent icon name.",
                    },
                    {
                        name: "meta",
                        displayName: "Meta",
                        type: IRType.optional({
                            type: IRType.map({
                                keyType: IRType.string({}),
                                valueType: IRType.unknown({}),
                            }),
                        }),
                        description: "Namespaced source-provider meta.",
                    },
                ],
            }),
        },
        {
            name: "Deprecation",
            type: IRType.struct({
                fields: [
                    {
                        name: "message",
                        displayName: "Message",
                        type: IRType.string({}),
                    },
                ],
            }),
        },
        {
            name: "StringSuggestion",
            description: "A suggested value for a string.",
            type: IRType.struct({
                fields: [
                    {
                        name: "value",
                        displayName: "Value",
                        type: IRType.string({}),
                    },
                    {
                        name: "label",
                        displayName: "Label",
                        type: IRType.optional({ type: IRType.string({}) }),
                    },
                ],
            }),
        },
        {
            name: "StringEnumConstraint",
            description: "Constrains a string to a set of allowed values.",
            type: IRType.struct({
                fields: [
                    {
                        name: "options",
                        displayName: "Options",
                        type: IRType.list({
                            elementType: IRType.reference({ name: "StringSuggestion" }),
                        }),
                    },
                ],
            }),
        },
        {
            name: "StringRegexConstraint",
            description: "Constrains a string to a regex.",
            type: IRType.struct({
                fields: [
                    {
                        name: "regex",
                        displayName: "Regex",
                        type: IRType.string({}),
                    },
                ],
            }),
        },
        {
            name: "StringConstraint",
            description: "A constraint that can be applied to a string type.",
            type: IRType.union({
                variants: [
                    { name: "enum", type: IRType.reference({ name: "StringEnumConstraint" }) },
                    { name: "regex", type: IRType.reference({ name: "StringRegexConstraint" }) },
                ],
            }),
        },
        {
            name: "StringTypeDef",
            description: "A string type with optional constraints.",
            type: IRType.struct({
                fields: [
                    {
                        name: "constraint",
                        displayName: "Constraint",
                        type: IRType.optional({ type: IRType.reference({ name: "StringConstraint" }) }),
                    },
                    {
                        name: "suggestions",
                        displayName: "Suggestions",
                        type: IRType.optional({
                            type: IRType.list({
                                elementType: IRType.reference({ name: "StringSuggestion" }),
                            }),
                        }),
                    },
                ],
            }),
        },
        {
            name: "BooleanTypeDef",
            description: "A boolean type.",
            type: IRType.struct({ fields: [] }),
        },
        {
            name: "IntegerTypeDef",
            description: "A 32-bit integer type.",
            type: IRType.struct({ fields: [] }),
        },
        // TODO: Add a 64-bit integer ("long") type for integral values such as byte sizes.
        {
            name: "FloatTypeDef",
            description: "A 32-bit floating point type.",
            type: IRType.struct({ fields: [] }),
        },
        {
            name: "DoubleTypeDef",
            description: "A 64-bit floating point type.",
            type: IRType.struct({ fields: [] }),
        },
        {
            name: "DateTypeDef",
            description: "A date type (no time component).",
            type: IRType.struct({ fields: [] }),
        },
        {
            name: "TimestampTypeDef",
            description: "A timestamp type (instant in time).",
            type: IRType.struct({ fields: [] }),
        },
        {
            name: "GeopointTypeDef",
            description: "A geographic point (lat/lon).",
            type: IRType.struct({ fields: [] }),
        },
        {
            name: "SubscriptionTypeDef",
            description: "A subscription owned by the object property holding its handle.",
            type: IRType.struct({ fields: [] }),
        },
        {
            name: "UnknownTypeDef",
            description: "An opaque type whose shape is not known at schema time.",
            type: IRType.struct({ fields: [] }),
        },
        {
            name: "ListTypeDef",
            description: "A list/array type.",
            type: IRType.struct({
                fields: [
                    {
                        name: "elementType",
                        displayName: "Element Type",
                        type: IRType.reference({ name: "TypeDef" }),
                        description: "The type of elements in the list.",
                    },
                ],
            }),
        },
        {
            name: "StreamTypeDef",
            description: "An ordered stream of function results, scoped to one invocation.",
            type: IRType.struct({
                fields: [
                    {
                        name: "elementType",
                        displayName: "Element type",
                        type: IRType.reference({ name: "TypeDef" }),
                        description: "The type of each item.",
                    },
                ],
            }),
        },
        {
            name: "MapTypeDef",
            description: "A map/record type.",
            type: IRType.struct({
                fields: [
                    {
                        name: "keyType",
                        displayName: "Key Type",
                        type: IRType.reference({ name: "TypeDef" }),
                        description: "The type of keys (must be string right now).",
                    },
                    {
                        name: "valueType",
                        displayName: "Value Type",
                        type: IRType.reference({ name: "TypeDef" }),
                        description: "The type of values.",
                    },
                ],
            }),
        },
        {
            name: "FieldDef",
            description: "Definition of a field in a struct.",
            type: IRType.struct({
                fields: [
                    {
                        name: "name",
                        displayName: "Name",
                        type: IRType.string({}),
                        description: "The field name in code.",
                    },
                    {
                        name: "displayName",
                        displayName: "Display Name",
                        type: IRType.string({}),
                        description: "Human-readable name.",
                    },
                    {
                        name: "type",
                        displayName: "Type",
                        type: IRType.reference({ name: "TypeDef" }),
                        description: "The field's type.",
                    },
                    {
                        name: "description",
                        displayName: "Description",
                        type: IRType.optional({ type: IRType.string({}) }),
                        description: "Optional description.",
                    },
                    {
                        name: "deprecated",
                        displayName: "Deprecated?",
                        type: IRType.optional({ type: IRType.reference({ name: "Deprecation" }) }),
                    },
                ],
            }),
        },
        {
            name: "StructTypeDef",
            description: "A struct type with named fields.",
            type: IRType.struct({
                fields: [
                    {
                        name: "fields",
                        displayName: "Fields",
                        type: IRType.list({ elementType: IRType.reference({ name: "FieldDef" }) }),
                    },
                ],
            }),
        },
        {
            name: "VariantDef",
            description: "Definition of a variant in a discriminated union.",
            type: IRType.struct({
                fields: [
                    {
                        name: "name",
                        displayName: "Name",
                        type: IRType.string({}),
                        description: "The variant's discriminator value.",
                    },
                    {
                        name: "type",
                        displayName: "Type",
                        type: IRType.reference({ name: "TypeDef" }),
                        description: "The variant's payload type.",
                    },
                ],
            }),
        },
        {
            name: "UnionTypeDef",
            description: "A discriminated union type.",
            type: IRType.struct({
                fields: [
                    {
                        name: "variants",
                        displayName: "Variants",
                        type: IRType.list({ elementType: IRType.reference({ name: "VariantDef" }) }),
                    },
                ],
            }),
        },
        {
            name: "OptionalTypeDef",
            description: "Wraps a type to make it optional.",
            type: IRType.struct({
                fields: [
                    {
                        name: "type",
                        displayName: "Type",
                        type: IRType.reference({ name: "TypeDef" }),
                        description: "The wrapped type.",
                    },
                ],
            }),
        },
        {
            name: "ResultTypeDef",
            description: "A result type (ok or error).",
            type: IRType.struct({
                fields: [
                    {
                        name: "okType",
                        displayName: "Ok Type",
                        type: IRType.reference({ name: "TypeDef" }),
                        description: "The type of the success value.",
                    },
                    {
                        name: "errType",
                        displayName: "Error Type",
                        type: IRType.reference({ name: "TypeDef" }),
                        description: "The type of the error value.",
                    },
                ],
            }),
        },
        {
            name: "EncryptedTypeDef",
            description:
                "An opaque encrypted-value handle whose plaintext is available only through explicit decryption.",
            type: IRType.struct({
                fields: [
                    {
                        name: "type",
                        displayName: "Plaintext Type",
                        type: IRType.reference({ name: "TypeDef" }),
                        description: "The type returned by an authorized decrypt operation.",
                    },
                ],
            }),
        },
        {
            name: "ReferenceTypeDef",
            description: "A reference to a named type.",
            type: IRType.struct({
                fields: [
                    {
                        name: "name",
                        displayName: "Name",
                        type: IRType.string({}),
                        description: "The name of the referenced type.",
                    },
                ],
            }),
        },
        {
            name: "TypeDef",
            description:
                "A type definition. Can be a primitive, collection, struct, union, optional, result, or reference.",
            type: IRType.union({
                variants: [
                    { name: "string", type: IRType.reference({ name: "StringTypeDef" }) },
                    { name: "boolean", type: IRType.reference({ name: "BooleanTypeDef" }) },
                    { name: "integer", type: IRType.reference({ name: "IntegerTypeDef" }) },
                    { name: "float", type: IRType.reference({ name: "FloatTypeDef" }) },
                    { name: "double", type: IRType.reference({ name: "DoubleTypeDef" }) },
                    { name: "date", type: IRType.reference({ name: "DateTypeDef" }) },
                    { name: "timestamp", type: IRType.reference({ name: "TimestampTypeDef" }) },
                    { name: "geopoint", type: IRType.reference({ name: "GeopointTypeDef" }) },
                    { name: "list", type: IRType.reference({ name: "ListTypeDef" }) },
                    { name: "stream", type: IRType.reference({ name: "StreamTypeDef" }) },
                    { name: "map", type: IRType.reference({ name: "MapTypeDef" }) },
                    { name: "struct", type: IRType.reference({ name: "StructTypeDef" }) },
                    { name: "union", type: IRType.reference({ name: "UnionTypeDef" }) },
                    { name: "optional", type: IRType.reference({ name: "OptionalTypeDef" }) },
                    { name: "result", type: IRType.reference({ name: "ResultTypeDef" }) },
                    { name: "encrypted", type: IRType.reference({ name: "EncryptedTypeDef" }) },
                    { name: "reference", type: IRType.reference({ name: "ReferenceTypeDef" }) },
                    { name: "attachment", type: IRType.reference({ name: "AttachmentTypeDef" }) },
                    { name: "objectReference", type: IRType.reference({ name: "ObjectReferenceTypeDef" }) },
                    {
                        name: "ontologyReference",
                        type: IRType.reference({ name: "OntologyReferenceTypeDef" }),
                    },
                    { name: "egressReference", type: IRType.reference({ name: "EgressReferenceTypeDef" }) },
                    { name: "subscription", type: IRType.reference({ name: "SubscriptionTypeDef" }) },
                    { name: "unknown", type: IRType.reference({ name: "UnknownTypeDef" }) },
                ],
            }),
        },
        {
            name: "NamedTypeDef",
            description: "A named type definition that can be referenced by other types.",
            type: IRType.struct({
                fields: [
                    {
                        name: "id",
                        displayName: "ID",
                        type: IRType.optional({ type: IRType.string({}) }),
                        description:
                            "A stable identifier for this value type, assigned by its provider: it survives renames. Defaults to its name.",
                    },
                    {
                        name: "name",
                        displayName: "Name",
                        type: IRType.string({}),
                        description: "The type's name for use in code.",
                    },
                    {
                        name: "nominal",
                        displayName: "Nominal",
                        type: IRType.optional({ type: IRType.boolean({}) }),
                        description: "Distinguish checked SDK values by ontology ID and public type name.",
                    },
                    {
                        name: "description",
                        displayName: "Description",
                        type: IRType.optional({ type: IRType.string({}) }),
                        description: "Optional documentation for the type.",
                    },
                    {
                        name: "deprecated",
                        displayName: "Deprecated?",
                        type: IRType.optional({ type: IRType.reference({ name: "Deprecation" }) }),
                    },
                    {
                        name: "type",
                        displayName: "Type",
                        type: IRType.reference({ name: "TypeDef" }),
                        description: "The type definition.",
                    },
                ],
            }),
        },
        {
            name: "ImageMediaType",
            description: "A supported image media type.",
            type: IRType.string({
                constraint: IRStringConstraint.enum({
                    options: [
                        { value: "image/bmp", label: "BMP" },
                        { value: "image/tiff", label: "TIFF" },
                        { value: "image/nitf", label: "NITF" },
                        { value: "image/jp2", label: "JPEG 2000" },
                        { value: "image/jpeg", label: "JPEG" },
                        { value: "image/png", label: "PNG" },
                        { value: "image/gif", label: "GIF" },
                        { value: "image/svg+xml", label: "SVG" },
                        { value: "image/webp", label: "WebP" },
                    ],
                }),
            }),
        },
        {
            name: "DimensionsConstraint",
            description: "Constrains intrinsic pixel dimensions.",
            type: IRType.struct({
                fields: [
                    {
                        name: "width",
                        displayName: "Width",
                        type: IRType.optional({
                            type: IRType.struct({
                                fields: [
                                    {
                                        name: "min",
                                        displayName: "Minimum",
                                        type: IRType.optional({ type: IRType.integer({}) }),
                                    },
                                    {
                                        name: "max",
                                        displayName: "Maximum",
                                        type: IRType.optional({ type: IRType.integer({}) }),
                                    },
                                ],
                            }),
                        }),
                    },
                    {
                        name: "height",
                        displayName: "Height",
                        type: IRType.optional({
                            type: IRType.struct({
                                fields: [
                                    {
                                        name: "min",
                                        displayName: "Minimum",
                                        type: IRType.optional({ type: IRType.integer({}) }),
                                    },
                                    {
                                        name: "max",
                                        displayName: "Maximum",
                                        type: IRType.optional({ type: IRType.integer({}) }),
                                    },
                                ],
                            }),
                        }),
                    },
                ],
            }),
        },
        {
            name: "ImageAttachmentConstraint",
            description: "Constraints specific to image attachments.",
            type: IRType.struct({
                fields: [
                    {
                        name: "mediaTypes",
                        displayName: "Media types",
                        type: IRType.optional({
                            type: IRType.list({ elementType: IRType.reference({ name: "ImageMediaType" }) }),
                        }),
                    },
                    {
                        name: "dimensions",
                        displayName: "Dimensions",
                        type: IRType.optional({
                            type: IRType.reference({ name: "DimensionsConstraint" }),
                        }),
                    },
                ],
            }),
        },
        {
            name: "AttachmentContentConstraint",
            description: "Content-specific attachment constraints.",
            type: IRType.union({
                variants: [
                    {
                        name: "image",
                        type: IRType.reference({ name: "ImageAttachmentConstraint" }),
                    },
                ],
            }),
        },
        {
            name: "AttachmentConstraint",
            description: "Constraints applied to an attachment.",
            type: IRType.struct({
                fields: [
                    {
                        name: "size",
                        displayName: "Size",
                        type: IRType.optional({
                            type: IRType.struct({
                                fields: [
                                    {
                                        name: "min",
                                        displayName: "Minimum",
                                        type: IRType.optional({ type: IRType.double({}) }),
                                    },
                                    {
                                        name: "max",
                                        displayName: "Maximum",
                                        type: IRType.optional({ type: IRType.double({}) }),
                                    },
                                ],
                            }),
                        }),
                    },
                    {
                        name: "content",
                        displayName: "Content",
                        type: IRType.optional({
                            type: IRType.reference({ name: "AttachmentContentConstraint" }),
                        }),
                    },
                ],
            }),
        },
        {
            name: "AttachmentTypeDef",
            description: "A file handle with optional constraints.",
            type: IRType.struct({
                fields: [
                    {
                        name: "constraint",
                        displayName: "Constraint",
                        type: IRType.optional({ type: IRType.reference({ name: "AttachmentConstraint" }) }),
                    },
                    {
                        name: "meta",
                        displayName: "Meta",
                        type: IRType.optional({
                            type: IRType.map({ keyType: IRType.string({}), valueType: IRType.unknown({}) }),
                        }),
                    },
                ],
            }),
        },
        {
            name: "EgressReferenceTypeDef",
            description:
                "A handle to the egress binding for the owning record. Credentials and destinations stay on the host.",
            type: IRType.struct({
                fields: [{ name: "egress", displayName: "Egress", type: IRType.string({}) }],
            }),
        },
        {
            name: "OntologyReferenceTypeDef",
            description: "An opaque reference to an ontology instance within this deployment.",
            type: IRType.struct({
                fields: [
                    {
                        name: "ontology",
                        displayName: "Ontology",
                        type: IRType.optional({ type: IRType.string({}) }),
                        description:
                            "The logical ontology ID. Omit for a dynamic reference whose target is determined by the stored handle.",
                    },
                ],
            }),
        },
        {
            name: "ObjectReferenceTypeDef",
            description: "A reference to an ontology object type.",
            type: IRType.struct({
                fields: [
                    {
                        name: "objectType",
                        displayName: "Object type",
                        type: IRType.string({}),
                        description: "The referenced object type name.",
                    },
                ],
            }),
        },
        {
            name: "PropertyDef",
            description: "A property on an Object type.",
            type: IRType.struct({
                fields: [
                    {
                        name: "id",
                        displayName: "ID",
                        type: IRType.optional({ type: IRType.string({}) }),
                        description:
                            "A stable identifier for this property, assigned by its provider: it survives renames. Defaults to its name.",
                    },
                    {
                        name: "name",
                        displayName: "Name",
                        type: IRType.string({}),
                        description: "The property's name.",
                    },
                    {
                        name: "displayName",
                        displayName: "Display name",
                        type: IRType.string({}),
                        description: "Human-readable name.",
                    },
                    {
                        name: "type",
                        displayName: "Type",
                        type: IRType.reference({ name: "TypeDef" }),
                        description: "The property's type.",
                    },
                    {
                        name: "description",
                        displayName: "Description",
                        type: IRType.optional({ type: IRType.string({}) }),
                        description: "Optional description.",
                    },
                    {
                        name: "deprecated",
                        displayName: "Deprecated?",
                        type: IRType.optional({ type: IRType.reference({ name: "Deprecation" }) }),
                    },
                ],
            }),
        },
        {
            name: "ObjectLifecycle",
            description:
                "Action types that manage an object's lifecycle. A missing operation may be unsupported.",
            type: IRType.struct({
                fields: ["create", "update", "delete"].map((name) => ({
                    name,
                    displayName: name,
                    type: IRType.optional({ type: IRType.string({}) }),
                })),
            }),
        },
        {
            name: "ObjectTypeDef",
            description: "An object type in the ontology.",
            type: IRType.struct({
                fields: [
                    {
                        name: "id",
                        displayName: "ID",
                        type: IRType.optional({ type: IRType.string({}) }),
                        description:
                            "A stable identifier for this object type, assigned by its provider: it survives renames. Defaults to its name.",
                    },
                    {
                        name: "name",
                        displayName: "Name",
                        type: IRType.string({}),
                        description: "The object type's programmatic name.",
                    },
                    {
                        name: "displayName",
                        displayName: "Display name",
                        type: IRType.string({}),
                        description: "Human-readable name.",
                    },
                    {
                        name: "pluralDisplayName",
                        displayName: "Plural display name",
                        type: IRType.string({}),
                    },
                    {
                        name: "primaryKey",
                        displayName: "Primary key",
                        type: IRType.string({}),
                        description: "The name of the property that serves as primary key.",
                    },
                    {
                        name: "title",
                        displayName: "Title",
                        type: IRType.optional({ type: IRType.string({}) }),
                        description:
                            "The optional property name used as the human-readable title for an object.",
                    },
                    {
                        name: "icon",
                        displayName: "Icon",
                        type: IRType.optional({ type: IRType.reference({ name: "IconDescriptor" }) }),
                        description: "Optional portable icon descriptor.",
                    },
                    {
                        name: "color",
                        displayName: "Color",
                        type: IRType.optional({ type: IRType.string({}) }),
                        description: "Optional display color independent of the icon.",
                    },
                    {
                        name: "properties",
                        displayName: "Properties",
                        type: IRType.list({ elementType: IRType.reference({ name: "PropertyDef" }) }),
                        description: "The object's properties.",
                    },
                    {
                        name: "lifecycle",
                        displayName: "Lifecycle",
                        type: IRType.optional({ type: IRType.reference({ name: "ObjectLifecycle" }) }),
                    },
                    {
                        name: "description",
                        displayName: "Description",
                        type: IRType.optional({ type: IRType.string({}) }),
                        description: "Optional description.",
                    },
                    {
                        name: "deprecated",
                        displayName: "Deprecated?",
                        type: IRType.optional({ type: IRType.reference({ name: "Deprecation" }) }),
                    },
                ],
            }),
        },
        {
            name: "LinkTypeSideDef",
            type: IRType.struct({
                fields: [
                    {
                        name: "objectType",
                        displayName: "Object type",
                        type: IRType.string({}),
                    },
                    {
                        name: "name",
                        displayName: "Name",
                        type: IRType.string({}),
                    },
                    {
                        name: "displayName",
                        displayName: "Display name",
                        type: IRType.string({}),
                    },
                ],
            }),
        },
        {
            name: "LinkCardinality",
            description: "The cardinality of a link from the source's perspective.",
            type: IRType.string({
                constraint: IRStringConstraint.enum({
                    options: [
                        { value: "one", label: "One" },
                        { value: "many", label: "Many" },
                    ],
                }),
            }),
        },
        {
            name: "LinkTypeDef",
            description: "A relationship between two object types.",
            type: IRType.struct({
                fields: [
                    {
                        name: "id",
                        displayName: "ID",
                        type: IRType.optional({ type: IRType.string({}) }),
                        description:
                            "A stable identifier for this link type, assigned by its provider. Defaults to the source object type and `target.name`.",
                    },
                    {
                        name: "source",
                        displayName: "Source",
                        type: IRType.reference({ name: "LinkTypeSideDef" }),
                    },
                    {
                        name: "target",
                        displayName: "Target",
                        type: IRType.reference({ name: "LinkTypeSideDef" }),
                    },
                    {
                        name: "foreignKey",
                        displayName: "Foreign key",
                        type: IRType.string({}),
                        description: "The foreign key on the source.",
                    },
                    {
                        name: "cardinality",
                        displayName: "Cardinality",
                        type: IRType.string({
                            constraint: IRStringConstraint.enum({
                                options: [
                                    { value: "one", label: "One" },
                                    { value: "many", label: "Many" },
                                ],
                            }),
                        }),
                        description: "How many sources are linked to the target.",
                    },
                ],
            }),
        },
        {
            name: "ActionParameterDef",
            description: "A parameter of an Action type.",
            type: IRType.struct({
                fields: [
                    {
                        name: "id",
                        displayName: "ID",
                        type: IRType.optional({ type: IRType.string({}) }),
                        description:
                            "A stable identifier within the action type. Defaults to the parameter name.",
                    },
                    {
                        name: "name",
                        displayName: "Name",
                        type: IRType.string({}),
                        description: "The parameter's name.",
                    },
                    {
                        name: "displayName",
                        displayName: "Display name",
                        type: IRType.string({}),
                        description: "Human-readable name.",
                    },
                    {
                        name: "type",
                        displayName: "Type",
                        type: IRType.reference({ name: "TypeDef" }),
                        description: "The parameter's type.",
                    },
                    {
                        name: "description",
                        displayName: "Description",
                        type: IRType.optional({ type: IRType.string({}) }),
                        description: "Optional description.",
                    },
                    {
                        name: "deprecated",
                        displayName: "Deprecated?",
                        type: IRType.optional({ type: IRType.reference({ name: "Deprecation" }) }),
                    },
                    {
                        name: "defaultValue",
                        displayName: "Default value",
                        type: IRType.optional({ type: IRType.reference({ name: "Expression" }) }),
                        description: "The expression used when the caller does not provide a value.",
                    },
                ],
            }),
        },
        {
            name: "InputReferenceExpression",
            description: "Reads a named input from the root expression scope.",
            type: IRType.struct({
                fields: [
                    {
                        name: "name",
                        displayName: "Name",
                        type: IRType.string({}),
                    },
                ],
            }),
        },
        {
            name: "LocalReferenceExpression",
            description: "Reads a named lexically scoped expression binding.",
            type: IRType.struct({
                fields: [
                    {
                        name: "name",
                        displayName: "Name",
                        type: IRType.string({}),
                    },
                ],
            }),
        },
        {
            name: "ContextReferenceExpression",
            description: "Reads a named value from the expression context.",
            type: IRType.struct({
                fields: [
                    {
                        name: "name",
                        displayName: "Name",
                        type: IRType.string({}),
                    },
                ],
            }),
        },
        {
            name: "GetAtExpression",
            description: "Reads a structural path from a source expression.",
            type: IRType.struct({
                fields: [
                    {
                        name: "source",
                        displayName: "Source",
                        type: IRType.reference({ name: "Expression" }),
                    },
                    {
                        name: "path",
                        displayName: "Path",
                        type: IRType.list({ elementType: IRType.string({}) }),
                    },
                ],
            }),
        },
        {
            name: "LookupExpression",
            description: "Resolves an object reference to its ontology object.",
            type: IRType.struct({
                fields: [
                    {
                        name: "reference",
                        displayName: "Reference",
                        type: IRType.reference({ name: "Expression" }),
                    },
                ],
            }),
        },
        {
            name: "RelatedExpression",
            description:
                "Reads a named ontology relationship from a source object. A to-one direction returns an optional object; a to-many direction returns a list of objects. Execution support depends on the expression context.",
            type: IRType.struct({
                fields: [
                    {
                        name: "source",
                        displayName: "Source",
                        type: IRType.reference({ name: "Expression" }),
                    },
                    {
                        name: "link",
                        displayName: "Link",
                        type: IRType.string({}),
                    },
                ],
            }),
        },
        {
            name: "StructExpressionField",
            description: "A named field constructed by a struct expression.",
            type: IRType.struct({
                fields: [
                    {
                        name: "name",
                        displayName: "Name",
                        type: IRType.string({}),
                    },
                    {
                        name: "value",
                        displayName: "Value",
                        type: IRType.reference({ name: "Expression" }),
                    },
                ],
            }),
        },
        {
            name: "StructExpression",
            description: "Constructs a struct value from field expressions.",
            type: IRType.struct({
                fields: [
                    {
                        name: "fields",
                        displayName: "Fields",
                        type: IRType.list({
                            elementType: IRType.reference({
                                name: "StructExpressionField",
                            }),
                        }),
                    },
                ],
            }),
        },
        {
            name: "MapExpression",
            description: "Maps each element of a list to a new value.",
            type: IRType.struct({
                fields: [
                    {
                        name: "source",
                        displayName: "Source",
                        type: IRType.reference({ name: "Expression" }),
                    },
                    {
                        name: "binding",
                        displayName: "Binding",
                        type: IRType.string({}),
                    },
                    {
                        name: "body",
                        displayName: "Body",
                        type: IRType.reference({ name: "Expression" }),
                    },
                ],
            }),
        },
        {
            name: "UuidExpression",
            description: "Generates a UUID value.",
            type: IRType.struct({
                fields: [],
            }),
        },
        {
            name: "CreateOntologyExpression",
            description:
                "Allocate a reference and bind its inputs. Projections of the same module instance share an action-local allocation number.",
            type: IRType.struct({
                fields: [
                    { name: "ontology", displayName: "Ontology", type: IRType.string({}) },
                    {
                        name: "instance",
                        displayName: "Module instance",
                        type: IRType.optional({ type: IRType.integer({}) }),
                    },
                    {
                        name: "inputs",
                        displayName: "Inputs",
                        type: IRType.optional({ type: IRType.reference({ name: "Expression" }) }),
                    },
                ],
            }),
        },
        {
            name: "DeriveEgressExpression",
            description: "Issue a fresh approval for a bound egress slot in an action assignment.",
            type: IRType.struct({
                fields: [{ name: "egress", displayName: "Egress", type: IRType.string({}) }],
            }),
        },
        {
            name: "SubscribeExpression",
            description: "Install a query subscription under the authenticated caller in an action.",
            type: IRType.struct({
                fields: [
                    {
                        name: "expression",
                        displayName: "Definition",
                        type: IRType.reference({ name: "Expression" }),
                    },
                ],
            }),
        },
        {
            name: "UserExpression",
            description:
                "The authenticated account identifier in this ontology, or absent for anonymous access.",
            type: IRType.struct({ fields: [] }),
        },
        {
            name: "NowExpression",
            description: "Returns the current timestamp.",
            type: IRType.struct({
                fields: [],
            }),
        },
        {
            name: "LiteralExpression",
            description: "A static literal value.",
            type: IRType.struct({
                fields: [
                    {
                        name: "value",
                        displayName: "Value",
                        type: IRType.unknown({}),
                        description: "The literal value.",
                    },
                ],
            }),
        },
        {
            name: "Expression",
            description: "An expression that resolves to a value.",
            type: IRType.union({
                variants: [
                    {
                        name: "inputReference",
                        type: IRType.reference({ name: "InputReferenceExpression" }),
                    },
                    {
                        name: "contextReference",
                        type: IRType.reference({ name: "ContextReferenceExpression" }),
                    },
                    {
                        name: "localReference",
                        type: IRType.reference({ name: "LocalReferenceExpression" }),
                    },
                    {
                        name: "getAt",
                        type: IRType.reference({ name: "GetAtExpression" }),
                    },
                    {
                        name: "lookup",
                        type: IRType.reference({ name: "LookupExpression" }),
                    },
                    {
                        name: "related",
                        type: IRType.reference({ name: "RelatedExpression" }),
                    },
                    {
                        name: "struct",
                        type: IRType.reference({ name: "StructExpression" }),
                    },
                    {
                        name: "map",
                        type: IRType.reference({ name: "MapExpression" }),
                    },
                    {
                        name: "subscribe",
                        type: IRType.reference({ name: "SubscribeExpression" }),
                    },
                    {
                        name: "createOntology",
                        type: IRType.reference({ name: "CreateOntologyExpression" }),
                    },
                    {
                        name: "deriveEgress",
                        type: IRType.reference({ name: "DeriveEgressExpression" }),
                    },
                    {
                        name: "uuid",
                        type: IRType.reference({ name: "UuidExpression" }),
                    },
                    {
                        name: "user",
                        type: IRType.reference({ name: "UserExpression" }),
                    },
                    {
                        name: "now",
                        type: IRType.reference({ name: "NowExpression" }),
                    },
                    {
                        name: "literal",
                        type: IRType.reference({ name: "LiteralExpression" }),
                    },
                    ...queryExpressionVariants,
                ],
            }),
        },
        {
            name: "PropertyAssignment",
            description: "Assigns an expression to a property path on an object written by an action.",
            type: IRType.struct({
                fields: [
                    {
                        name: "property",
                        displayName: "Property",
                        type: IRType.list({ elementType: IRType.string({}) }),
                    },
                    {
                        name: "value",
                        displayName: "Value",
                        type: IRType.reference({ name: "Expression" }),
                    },
                ],
            }),
        },
        {
            name: "CreateObjectEdit",
            description: "Creates an object and assigns property values.",
            type: IRType.struct({
                fields: [
                    {
                        name: "objectType",
                        displayName: "Object type",
                        type: IRType.string({}),
                    },
                    {
                        name: "values",
                        displayName: "Values",
                        type: IRType.list({ elementType: IRType.reference({ name: "PropertyAssignment" }) }),
                    },
                ],
            }),
        },
        {
            name: "UpdateObjectEdit",
            description: "Updates a referenced object and assigns property values.",
            type: IRType.struct({
                fields: [
                    {
                        name: "object",
                        displayName: "Object",
                        type: IRType.reference({ name: "InputReferenceExpression" }),
                    },
                    {
                        name: "values",
                        displayName: "Values",
                        type: IRType.list({ elementType: IRType.reference({ name: "PropertyAssignment" }) }),
                    },
                ],
            }),
        },
        {
            name: "DeleteObjectEdit",
            description: "Deletes a referenced object.",
            type: IRType.struct({
                fields: [
                    {
                        name: "object",
                        displayName: "Object",
                        type: IRType.reference({ name: "InputReferenceExpression" }),
                    },
                ],
            }),
        },
        {
            name: "ConditionalEdit",
            description:
                "Evaluate the predicate once and execute the selected edits in the current transaction.",
            type: IRType.struct({
                fields: [
                    {
                        name: "condition",
                        displayName: "Condition",
                        type: IRType.reference({ name: "Expression" }),
                    },
                    {
                        name: "then",
                        displayName: "Then",
                        type: IRType.list({ elementType: IRType.reference({ name: "ObjectEdit" }) }),
                    },
                    {
                        name: "else",
                        displayName: "Else",
                        type: IRType.list({ elementType: IRType.reference({ name: "ObjectEdit" }) }),
                    },
                ],
            }),
        },
        {
            name: "ObjectEdit",
            description: "An object edit or conditional group of edits in an atomic program.",
            type: IRType.union({
                variants: [
                    {
                        name: "createObject",
                        type: IRType.reference({ name: "CreateObjectEdit" }),
                    },
                    {
                        name: "updateObject",
                        type: IRType.reference({ name: "UpdateObjectEdit" }),
                    },
                    {
                        name: "deleteObject",
                        type: IRType.reference({ name: "DeleteObjectEdit" }),
                    },
                    {
                        name: "if",
                        type: IRType.reference({ name: "ConditionalEdit" }),
                    },
                ],
            }),
        },
        {
            name: "AtomicProgram",
            description:
                "A single transaction, also usable as a durable program instruction or a replica prediction.",
            type: IRType.struct({
                fields: [
                    {
                        name: "kind",
                        displayName: "Kind",
                        type: IRType.string({
                            constraint: IRStringConstraint.enum({ options: [{ value: "atomic" }] }),
                        }),
                    },
                    {
                        name: "edits",
                        displayName: "Edits",
                        type: IRType.list({ elementType: IRType.reference({ name: "ObjectEdit" }) }),
                    },
                ],
            }),
        },
        {
            name: "ActionTypeDef",
            description: "An action type in the ontology.",
            type: IRType.struct({
                fields: [
                    {
                        name: "id",
                        displayName: "ID",
                        type: IRType.optional({ type: IRType.string({}) }),
                        description:
                            "A stable identifier for this action type, assigned by its provider: it survives renames. Defaults to its name.",
                    },
                    {
                        name: "meta",
                        displayName: "Meta",
                        type: IRType.optional({
                            type: IRType.map({
                                keyType: IRType.string({}),
                                valueType: IRType.unknown({}),
                            }),
                        }),
                        description: "Provider-specific metadata used to execute this action.",
                    },
                    {
                        name: "name",
                        displayName: "Name",
                        type: IRType.string({}),
                        description: "The object type's programmatic name.",
                    },
                    {
                        name: "displayName",
                        displayName: "Display name",
                        type: IRType.string({}),
                        description: "Human-readable name.",
                    },
                    {
                        name: "icon",
                        displayName: "Icon",
                        type: IRType.optional({ type: IRType.reference({ name: "IconDescriptor" }) }),
                        description: "Optional portable icon descriptor.",
                    },
                    {
                        name: "color",
                        displayName: "Color",
                        type: IRType.optional({ type: IRType.string({}) }),
                        description: "Optional display color independent of the icon.",
                    },
                    {
                        name: "parameters",
                        displayName: "Parameters",
                        type: IRType.list({ elementType: IRType.reference({ name: "ActionParameterDef" }) }),
                        description: "Parameters accepted by the action.",
                    },
                    {
                        name: "returnType",
                        displayName: "Return type",
                        type: IRType.optional({ type: IRType.reference({ name: "TypeDef" }) }),
                        description:
                            "Authoritative action result. Omission means void; optimistic execution has no result.",
                    },
                    {
                        name: "program",
                        displayName: "Program",
                        type: IRType.optional({ type: IRType.reference({ name: "AtomicProgram" }) }),
                        description:
                            "Local transaction. Replicas can replay it unless an explicit prediction is supplied.",
                    },
                    {
                        name: "prediction",
                        displayName: "Prediction",
                        type: IRType.optional({ type: IRType.reference({ name: "AtomicProgram" }) }),
                        description:
                            "A replica-only program. An authority never runs this program to commit a request.",
                    },
                    {
                        name: "description",
                        displayName: "Description",
                        type: IRType.optional({ type: IRType.string({}) }),
                        description: "Optional description.",
                    },
                    {
                        name: "deprecated",
                        displayName: "Deprecated?",
                        type: IRType.optional({ type: IRType.reference({ name: "Deprecation" }) }),
                    },
                ],
            }),
        },
        {
            name: "FunctionParameterDef",
            description: "A parameter accepted by a function.",
            type: IRType.struct({
                fields: [
                    {
                        name: "name",
                        displayName: "Name",
                        type: IRType.string({}),
                        description: "The function parameter's programmatic name.",
                    },
                    {
                        name: "displayName",
                        displayName: "Display name",
                        type: IRType.string({}),
                        description: "Human-readable name.",
                    },
                    {
                        name: "type",
                        displayName: "Type",
                        type: IRType.reference({ name: "TypeDef" }),
                    },
                    {
                        name: "description",
                        displayName: "Description",
                        type: IRType.optional({ type: IRType.string({}) }),
                        description: "Optional description.",
                    },
                    {
                        name: "deprecated",
                        displayName: "Deprecated?",
                        type: IRType.optional({ type: IRType.reference({ name: "Deprecation" }) }),
                    },
                ],
            }),
        },
        {
            name: "FunctionDef",
            description: "A runnable function in the ontology.",
            type: IRType.struct({
                fields: [
                    {
                        name: "id",
                        displayName: "ID",
                        type: IRType.optional({ type: IRType.string({}) }),
                        description:
                            "A stable identifier for this function, assigned by its provider: it survives renames. Defaults to its name.",
                    },
                    {
                        name: "name",
                        displayName: "Name",
                        type: IRType.string({}),
                        description: "The function's programmatic name.",
                    },
                    {
                        name: "displayName",
                        displayName: "Display name",
                        type: IRType.string({}),
                        description: "Human-readable name.",
                    },
                    {
                        name: "parameters",
                        displayName: "Parameters",
                        type: IRType.list({
                            elementType: IRType.reference({ name: "FunctionParameterDef" }),
                        }),
                        description: "The function's parameters.",
                    },
                    {
                        name: "returnType",
                        displayName: "Return type",
                        type: IRType.reference({ name: "TypeDef" }),
                        description: "The function's return type.",
                    },
                    {
                        name: "description",
                        displayName: "Description",
                        type: IRType.optional({ type: IRType.string({}) }),
                        description: "Optional description.",
                    },
                    {
                        name: "deprecated",
                        displayName: "Deprecated?",
                        type: IRType.optional({ type: IRType.reference({ name: "Deprecation" }) }),
                    },
                ],
            }),
        },
        {
            name: "OntologyIR",
            description: "The root ontology definition containing all type definitions.",
            type: IRType.struct({
                fields: [
                    {
                        name: "id",
                        displayName: "Ontology ID",
                        type: IRType.optional({ type: IRType.string({}) }),
                        description:
                            "Stable identity of this logical ontology across revisions and deployments.",
                    },
                    {
                        name: "types",
                        displayName: "Named types",
                        type: IRType.list({ elementType: IRType.reference({ name: "NamedTypeDef" }) }),
                        description: "Named, reusable value types.",
                    },
                    {
                        name: "objectTypes",
                        displayName: "Object types",
                        type: IRType.list({ elementType: IRType.reference({ name: "ObjectTypeDef" }) }),
                        description: "Object type definitions.",
                    },
                    {
                        name: "linkTypes",
                        displayName: "Link types",
                        type: IRType.list({ elementType: IRType.reference({ name: "LinkTypeDef" }) }),
                        description: "Relationship definitions between object types.",
                    },
                    {
                        name: "actionTypes",
                        displayName: "Action types",
                        type: IRType.list({ elementType: IRType.reference({ name: "ActionTypeDef" }) }),
                        description: "Action type definitions.",
                    },
                    {
                        name: "functions",
                        displayName: "Functions",
                        type: IRType.list({ elementType: IRType.reference({ name: "FunctionDef" }) }),
                        description: "Function definitions.",
                    },
                    {
                        name: "displayName",
                        displayName: "Display name",
                        type: IRType.optional({ type: IRType.string({}) }),
                    },
                    {
                        name: "description",
                        displayName: "Description",
                        type: IRType.optional({ type: IRType.string({}) }),
                    },
                    {
                        name: "policy",
                        displayName: "Policy",
                        type: IRType.optional({ type: IRType.reference({ name: "PolicyDef" }) }),
                    },
                    {
                        name: "user",
                        displayName: "User",
                        type: IRType.optional({ type: IRType.reference({ name: "TypeDef" }) }),
                        description:
                            "Account id or object reference. Wrap in optional to allow anonymous callers.",
                    },
                    {
                        name: "context",
                        displayName: "Context",
                        type: IRType.optional({ type: IRType.reference({ name: "ContextDef" }) }),
                        description: "Additional values bound for the lifetime of the current request.",
                    },
                ],
            }),
        },
    ],
    objectTypes: [],
    linkTypes: [],
    actionTypes: [],
    functions: [],
} satisfies OntologyIR;
