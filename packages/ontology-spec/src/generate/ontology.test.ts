import { describe, expect, it } from "vitest";
import { Type, Expression } from "../ir/index.js";
import { generateOntology } from "./ontology.js";
import type { OntologyIR } from "../ir/index.js";

describe("generateOntology", () => {
    it("leaves provider ids out of generated source", () => {
        const output = generateOntology({
            types: [{ id: "provider-status", name: "Status", type: Type.string({}) }],
            linkTypes: [
                {
                    id: "provider-link",
                    source: { objectType: "Task", name: "tasks", displayName: "Tasks" },
                    target: { objectType: "Task", name: "parent", displayName: "Parent" },
                    foreignKey: "id",
                    cardinality: "one",
                },
            ],
            functions: [],
            objectTypes: [
                {
                    id: "provider-object-type",
                    name: "Task",
                    displayName: "Task",
                    pluralDisplayName: "Tasks",
                    primaryKey: "id",
                    properties: [
                        { id: "provider-property", name: "id", displayName: "ID", type: Type.string({}) },
                    ],
                },
            ],
            actionTypes: [
                {
                    id: "provider-action",
                    name: "complete",
                    displayName: "Complete",
                    parameters: [
                        { name: "id", id: "provider-parameter", displayName: "ID", type: Type.string() },
                    ],
                    logic: [],
                },
            ],
        });
        expect(output).not.toContain("provider-");
        expect(output).toContain("Task");
    });

    it("preserves object and action presentation metadata", () => {
        const ontology: OntologyIR = {
            types: [],
            objectTypes: [
                {
                    name: "Employee",
                    displayName: "Employee",
                    pluralDisplayName: "Employees",
                    primaryKey: "id",
                    title: "name",
                    icon: {
                        name: "person",
                        meta: {
                            blueprint: {
                                name: "person",
                            },
                        },
                    },
                    color: "#2d72d2",
                    properties: [
                        { name: "id", displayName: "ID", type: Type.string({}) },
                        {
                            name: "name",
                            displayName: "Name",
                            type: Type.string({
                                suggestions: [
                                    {
                                        value: "Ada",
                                        label: "Ada Lovelace",
                                    },
                                ],
                            }),
                        },
                    ],
                },
            ],
            linkTypes: [],
            actionTypes: [
                {
                    name: "createEmployee",
                    displayName: "Create employee",
                    icon: { name: "plus-circle" },
                    color: "#15b371",
                    parameters: [],
                    logic: [],
                },
            ],
            functions: [],
        };

        const output = generateOntology(ontology);
        expect(output).toContain('title: "name"');
        expect(output).toContain('name: "person"');
        expect(output).toContain('color: "#2d72d2"');
        expect(output).toContain('name: "plus-circle"');
        expect(output).toContain('color: "#15b371"');
        expect(output).toContain("suggestions: [");
        expect(output).toContain('label: "Ada Lovelace"');
    });

    it("preserves the ontology context type", () => {
        const ontology: OntologyIR = {
            types: [],
            objectTypes: [
                {
                    name: "Membership",
                    displayName: "Membership",
                    pluralDisplayName: "Memberships",
                    primaryKey: "id",
                    properties: [{ name: "id", displayName: "ID", type: Type.string({}) }],
                },
            ],
            linkTypes: [],
            actionTypes: [],
            functions: [],
            context: {
                type: Type.struct({
                    fields: [
                        {
                            name: "user",
                            displayName: "User",
                            type: Type.optional({
                                type: Type.objectReference({
                                    objectType: "Membership",
                                }),
                            }),
                        },
                    ],
                }),
            },
        };

        const output = generateOntology(ontology);
        expect(output).toContain("context:");
        expect(output).toContain('kind: "struct"');
        expect(output).toContain('objectType: "Membership"');
    });

    it("preserves value-reference action parameter defaults", () => {
        const ontology: OntologyIR = {
            types: [],
            objectTypes: [
                {
                    name: "Employee",
                    displayName: "Employee",
                    pluralDisplayName: "Employees",
                    primaryKey: "id",
                    properties: [
                        { name: "id", displayName: "ID", type: Type.string({}) },
                        { name: "name", displayName: "Name", type: Type.string({}) },
                    ],
                },
            ],
            linkTypes: [],
            actionTypes: [
                {
                    meta: {
                        provider: {
                            kind: "remote",
                        },
                    },
                    name: "updateEmployee",
                    displayName: "Update employee",
                    parameters: [
                        {
                            name: "employee",
                            displayName: "Employee",
                            type: Type.objectReference({ objectType: "Employee" }),
                        },
                        {
                            name: "name",
                            displayName: "Name",
                            type: Type.string({}),
                            defaultValue: Expression.getAt({
                                source: Expression.lookup({
                                    reference: Expression.inputReference({
                                        name: "employee",
                                    }),
                                }),
                                path: ["name"],
                            }),
                        },
                    ],
                    logic: [],
                },
            ],
            functions: [],
        };

        const output = generateOntology(ontology);
        expect(output).toContain('kind: "getAt"');
        expect(output).toContain('kind: "lookup"');
        expect(output).toContain('objectType: "Employee"');
        expect(output).toContain("meta: {");
        expect(output).toContain("provider: {");
        expect(output).toContain('kind: "remote"');
    });
});

it("does not silently emit empty objects for rich values in metadata", () => {
    const ir = (meta: Record<string, unknown>): OntologyIR => ({
        objectTypes: [],
        linkTypes: [],
        types: [],
        functions: [],
        actionTypes: [{ name: "add", displayName: "Add", parameters: [], logic: [], meta }],
    });
    const result = generateOntology(
        ir({
            counter: 3n,
            when: new Date(23),
            fields: new Map([["name", true]]),
            tags: new Set(["X"]),
            ["__proto__"]: 9,
        })
    );
    expect(result).toContain("3n");
    expect(result).toContain("new Date(23)");
    expect(result).toContain("new Map");
    expect(result).toContain("new Set");
    expect(result).toContain('["__proto__"]: 9');
    expect(() => generateOntology(ir({ bad: () => 0 }))).toThrow("Unsupported value");
    expect(() => generateOntology(ir({ bad: /x/u }))).toThrow("Unsupported value");
});
