import { TypeDef as Type } from "../ir/generated/builders.js";
import OntologyIRSchema from "../ir/schema.js";
import type { FieldDef, NamedTypeDef, OntologyIR } from "../ir/generated/types.js";

// The definition's own types, so a definition round-trips through meta rows. Ids are optional in a
// definition and required as rows: a definition without them is given its defaults
// (`withDefinitionIds`).
const identified = new Set([
    "ObjectTypeDef",
    "PropertyDef",
    "LinkTypeDef",
    "ActionTypeDef",
    "ActionParameterDef",
    "FunctionDef",
    "NamedTypeDef",
]);
// A deployment can change predictions without changing the ontology definition.
// Keep the release on the metadata row and load programs separately by artifact ID.
const release: FieldDef = {
    name: "release",
    displayName: "Release",
    type: Type.optional(
        Type.struct([
            { name: "id", displayName: "Release ID", type: Type.string() },
            { name: "generation", displayName: "Generation", type: Type.integer() },
            {
                name: "predictions",
                displayName: "Predictions",
                type: Type.list(
                    Type.struct([
                        { name: "actionTypeId", displayName: "Action type ID", type: Type.string() },
                        { name: "artifact", displayName: "Artifact", type: Type.string() },
                    ])
                ),
            },
        ])
    ),
};
const prediction: NamedTypeDef = {
    name: "Prediction",
    type: Type.struct([
        { name: "id", displayName: "Artifact ID", type: Type.string() },
        { name: "program", displayName: "Program", type: Type.reference("AtomicProgram") },
    ]),
};

const asMetadata = (type: NamedTypeDef): NamedTypeDef => {
    if (type.name === "OntologyDescriptor" && type.type.kind === "struct")
        return { ...type, type: Type.struct([...type.type.value.fields, release]) };
    if (!identified.has(type.name)) return type;
    if (type.type.kind !== "struct") throw new Error(`${type.name} must be a struct.`);
    return {
        ...type,
        type: Type.struct({
            fields: type.type.value.fields.map((field) =>
                field.name === "id" ? { ...field, type: Type.string({}) } : field
            ),
        }),
    };
};
const metaTypes = OntologyIRSchema.types.filter((type) => type.name !== "OntologyIR").map(asMetadata);

function lift(
    schema: Pick<OntologyIR, "types">,
    objectTypes: Record<
        string,
        { name?: string; primaryKey: string; displayName: string; pluralDisplayName: string }
    >
): Pick<OntologyIR, "types" | "objectTypes"> {
    return {
        types: schema.types.filter((type) => !(type.name in objectTypes)),
        objectTypes: schema.types
            .filter((type) => type.name in objectTypes)
            .map((type) => {
                if (type.type.kind !== "struct")
                    throw new Error("Can only lift struct type into object type.");
                const { name, primaryKey, displayName, pluralDisplayName } = objectTypes[type.name]!;
                return {
                    name: name ?? type.name,
                    displayName: displayName,
                    pluralDisplayName,
                    primaryKey,
                    deprecated: type.deprecated,
                    description: type.description,
                    properties: type.type.value.fields,
                };
            }),
    };
}

export default {
    ...lift(
        { types: [...metaTypes, prediction] },
        {
            OntologyDescriptor: {
                name: "Ontology",
                primaryKey: "id",
                displayName: "Ontology",
                pluralDisplayName: "Ontologies",
            },
            ObjectTypeDef: {
                name: "ObjectType",
                primaryKey: "name",
                displayName: "Object type",
                pluralDisplayName: "Object types",
            },
            LinkTypeDef: {
                name: "LinkType",
                primaryKey: "id",
                displayName: "Link type",
                pluralDisplayName: "Link types",
            },
            ActionTypeDef: {
                name: "ActionType",
                primaryKey: "name",
                displayName: "Action type",
                pluralDisplayName: "Action types",
            },
            Prediction: {
                primaryKey: "id",
                displayName: "Prediction",
                pluralDisplayName: "Predictions",
            },
            FunctionDef: {
                name: "Function",
                primaryKey: "name",
                displayName: "Function",
                pluralDisplayName: "Functions",
            },
            NamedTypeDef: {
                name: "ValueType",
                primaryKey: "name",
                displayName: "Value type",
                pluralDisplayName: "Value types",
            },
        }
    ),
    linkTypes: [
        {
            id: "LinkType:source",
            source: { objectType: "LinkType", name: "outgoingLinkTypes", displayName: "Outgoing link types" },
            target: {
                objectType: "ObjectType",
                name: "source",
                displayName: "Source",
            },
            foreignKey: "source.objectType",
            cardinality: "many",
        },
        {
            id: "LinkType:target",
            source: { objectType: "LinkType", name: "incomingLinkTypes", displayName: "Incoming link types" },
            target: { objectType: "ObjectType", name: "target", displayName: "Target" },
            foreignKey: "target.objectType",
            cardinality: "many",
        },
    ],
    actionTypes: [],
    functions: [],
} satisfies OntologyIR;
