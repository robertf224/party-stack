import { IconNames, type IconName } from "@party-stack/icons";
import { Schema } from "effect";
import { describe, expect, expectTypeOf, it } from "vitest";
import { compileEffectSchemas } from "../codecs/compiler.js";
import { IconNameOptions as irIcons } from "../ir/generated/constants.js";
import canonicalOntology from "../ir/schema.js";
import { IconNameOptions as metaIcons } from "./generated/constants.js";
import metaOntology from "./ontology.js";
import type { IconName as IrIconName } from "../ir/generated/types.js";
import type { IconName as MetaIconName, Ontology, Prediction } from "./generated/types.js";

describe("meta ontology runtime fields", () => {
    it("keeps generated IR and metadata icon names in sync with the icon vocabulary", () => {
        expectTypeOf<IrIconName>().toEqualTypeOf<IconName>();
        expectTypeOf<MetaIconName>().toEqualTypeOf<IconName>();
        expect(irIcons.map(({ value }) => value)).toEqual(IconNames);
        expect(metaIcons.map(({ value }) => value)).toEqual(IconNames);
    });

    it("gives definitions an optional provider id and preserves presentation metadata", () => {
        const objectType = canonicalOntology.types.find((type) => type.name === "ObjectTypeDef");
        const property = canonicalOntology.types.find((type) => type.name === "PropertyDef");
        const actionType = canonicalOntology.types.find((type) => type.name === "ActionTypeDef");
        const icon = canonicalOntology.types.find((type) => type.name === "IconDescriptor");

        expect(objectType?.type.kind).toBe("struct");
        expect(property?.type.kind).toBe("struct");
        expect(actionType?.type.kind).toBe("struct");
        if (
            objectType?.type.kind !== "struct" ||
            property?.type.kind !== "struct" ||
            actionType?.type.kind !== "struct"
        ) {
            throw new Error("Expected canonical object, property, and action definitions to be structs.");
        }

        const optionalString = { kind: "optional", value: { type: { kind: "string", value: {} } } };
        expect(objectType.type.value.fields.find(({ name }) => name === "id")?.type).toEqual(optionalString);
        expect(objectType.type.value.fields.find(({ name }) => name === "title")?.type).toEqual({
            kind: "optional",
            value: { type: { kind: "string", value: {} } },
        });
        expect(property.type.value.fields.find(({ name }) => name === "id")?.type).toEqual(optionalString);
        expect(actionType.type.value.fields.find(({ name }) => name === "id")?.type).toEqual(optionalString);
        expect(objectType.type.value.fields.map(({ name }) => name)).toEqual(
            expect.arrayContaining(["icon", "color"])
        );
        expect(actionType.type.value.fields.map(({ name }) => name)).toEqual(
            expect.arrayContaining(["icon", "color"])
        );
        expect(icon?.type.kind).toBe("struct");
        if (icon?.type.kind !== "struct") {
            throw new Error("Expected IconDescriptor to be a struct.");
        }
        expect(icon.type.value.fields.find(({ name }) => name === "name")?.type).toEqual({
            kind: "reference",
            value: { name: "IconName" },
        });
        expect(icon.type.value.fields.map(({ name }) => name)).toContain("meta");
        expect(icon.type.value.fields.map(({ name }) => name)).not.toContain("metadata");
        expect(actionType.type.value.fields.find(({ name }) => name === "meta")?.type).toEqual({
            kind: "optional",
            value: {
                type: {
                    kind: "map",
                    value: {
                        keyType: {
                            kind: "string",
                            value: {},
                        },
                        valueType: {
                            kind: "unknown",
                            value: {},
                        },
                    },
                },
            },
        });
    });

    it("loads release metadata and its prediction separately without requiring a deployment", () => {
        const { objectSchemas } = compileEffectSchemas(metaOntology);
        const ontology = Schema.decodeUnknownSync(objectSchemas.Ontology!);
        expect(ontology({ id: "ontology" })).toEqual({ id: "ontology" });
        const deployed: Ontology = {
            id: "ontology",
            release: {
                id: "release-1",
                generation: 2,
                predictions: [{ actionTypeId: "createTask", artifact: "program-1" }],
            },
        };
        expect(ontology(deployed)).toEqual(deployed);
        const artifact: Prediction = { id: "program-1", program: { kind: "atomic", edits: [] } };
        const prediction = Schema.decodeUnknownSync(objectSchemas.Prediction!);
        expect(prediction(artifact)).toEqual(artifact);
        expect(() => prediction({ ...artifact, program: { kind: "unknown", edits: [] } })).toThrow(
            /program.*kind/
        );
        expect(metaOntology.objectTypes.find(({ name }) => name === "Prediction")?.primaryKey).toBe("id");
    });

    it("requires the ids a definition may leave out", () => {
        const stringType = { kind: "string", value: {} };
        for (const name of ["ObjectType", "ActionType", "LinkType", "Function", "ValueType"]) {
            const objectType = metaOntology.objectTypes.find((type) => type.name === name);
            expect(objectType?.properties.find((property) => property.name === "id")?.type).toEqual(
                stringType
            );
        }
        const property = metaOntology.types.find((type) => type.name === "PropertyDef");
        if (property?.type.kind !== "struct") throw new Error("Expected PropertyDef to be a struct.");
        expect(property.type.value.fields.find(({ name }) => name === "id")?.type).toEqual(stringType);
    });
});
