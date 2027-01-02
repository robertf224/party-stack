import { fromBlueprintIconName } from "@party-stack/icons-blueprint";
import { convertFoundryObjectPropertyType } from "./convertMetaTypeDef.js";
import type { ObjectTypeFullMetadata, PropertyV2 } from "@osdk/foundry.ontologies";
import type {
    PropertyDef as MetaObjectProperty,
    ObjectType as MetaObjectType,
} from "@party-stack/ontology-spec/meta";

export function convertFoundryMetaObjectType(
    metadata: Pick<ObjectTypeFullMetadata, "objectType">
): MetaObjectType {
    const objectType = metadata.objectType;
    return {
        id: objectType.rid,
        name: objectType.apiName,
        displayName: objectType.displayName,
        pluralDisplayName: objectType.pluralDisplayName,
        primaryKey: objectType.primaryKey,
        title: objectType.titleProperty,
        icon: objectType.icon ? fromBlueprintIconName(objectType.icon.name) : undefined,
        color: objectType.icon?.color,
        description: objectType.description,
        properties: Object.entries(objectType.properties).map(([name, property]) =>
            convertFoundryObjectProperty(name, property, name === objectType.primaryKey)
        ),
    };
}

function convertFoundryObjectProperty(
    name: string,
    property: PropertyV2,
    required: boolean
): MetaObjectProperty {
    const valueType = property.valueTypeApiName
        ? { kind: "reference" as const, value: { name: property.valueTypeApiName } }
        : convertFoundryObjectPropertyType(property.dataType);
    const type =
        property.dataType.type === "cipherText" && property.valueTypeApiName
            ? { kind: "encrypted" as const, value: { type: valueType } }
            : valueType;
    return {
        id: property.rid,
        name,
        displayName: property.displayName ?? name,
        description: property.description,
        deprecated:
            property.status?.type === "deprecated"
                ? {
                      message: property.status.message,
                  }
                : undefined,
        type: required
            ? type
            : {
                  kind: "optional",
                  value: { type },
              },
    };
}
