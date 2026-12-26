import { describe, expect, it } from "vitest";
import { TypeDef as Type } from "./generated/builders.js";
import { linkTypeId, withDefinitionIds, withoutDefaultIds, withoutDefinitionIds } from "./ids.js";
import { validate } from "./validate.js";
import type { OntologyIR } from "./generated/types.js";

const definition: OntologyIR = {
    types: [{ name: "Status", type: Type.string({}) }],
    objectTypes: [
        {
            id: "provider-task",
            name: "Task",
            displayName: "Task",
            pluralDisplayName: "Tasks",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "ID", type: Type.string({}) },
                { name: "ownerId", displayName: "Owner", type: Type.string({}) },
            ],
        },
    ],
    linkTypes: [
        {
            source: { objectType: "Task", name: "tasks", displayName: "Tasks" },
            target: { objectType: "Task", name: "owner", displayName: "Owner" },
            foreignKey: "ownerId",
            cardinality: "many",
        },
    ],
    actionTypes: [
        {
            name: "edit",
            displayName: "Edit",
            parameters: [
                { name: "title", displayName: "Title", type: Type.string({}) },
                { id: "stable-owner", name: "owner", displayName: "Owner", type: Type.string({}) },
            ],
            logic: [],
        },
    ],
    functions: [],
};

describe("definition ids", () => {
    it("default to names, and for a link to its source type and traversal name", () => {
        const identified = withDefinitionIds(definition);
        expect(identified.objectTypes[0]?.id).toBe("provider-task");
        expect(identified.objectTypes[0]?.properties.map((property) => property.id)).toEqual([
            "id",
            "ownerId",
        ]);
        expect(identified.actionTypes[0]?.parameters.map((p) => p.id)).toEqual(["title", "stable-owner"]);
        expect(identified.types[0]?.id).toBe("Status");
        expect(identified.linkTypes[0]?.id).toBe("Task.owner");
        expect(linkTypeId(definition.linkTypes[0]!)).toBe("Task.owner");
    });

    it("rejects a parameter id colliding with another parameter's default identity", () => {
        const ir = withDefinitionIds(definition);
        ir.actionTypes[0]!.parameters[1]!.id = "title";
        const result = validate(ir);
        expect(
            result.kind === "err" &&
                result.value.some((issue) => issue.message.includes("duplicate action parameter id"))
        ).toBe(true);
    });

    it("removes all explicit definition IDs for portable output and keeps the input intact", () => {
        const identified = withDefinitionIds(definition);
        const portable = withoutDefinitionIds(identified);
        expect(portable.objectTypes[0]).not.toHaveProperty("id");
        expect(portable.actionTypes[0]!.parameters[1]).not.toHaveProperty("id");
        expect(portable.linkTypes[0]).not.toHaveProperty("id");
        expect(portable.objectTypes[0]?.primaryKey).toBe("id");
        expect(identified.actionTypes[0]!.parameters[1]?.id).toBe("stable-owner");
    });

    it("round-trip: dropping defaults restores the definition and keeps provider ids", () => {
        expect(withoutDefaultIds(withDefinitionIds(definition))).toEqual(definition);
    });
});
