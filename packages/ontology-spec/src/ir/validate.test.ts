import { describe, expect, it } from "vitest";
import { o } from "./generated/builders.js";
import { omitInvalid } from "./omitInvalid.js";
import { validate, ValidationResult } from "./validate.js";
import type { OntologyIR, TypeDef } from "./generated/types.js";

function expectOk(result: ValidationResult): void {
    expect(result.kind).toBe("ok");
}

function expectErr(result: ValidationResult, count?: number): void {
    expect(result.kind).toBe("err");
    if (count === undefined) return;
    if (result.kind !== "err") throw new Error("Expected validation errors");
    expect(result.value).toHaveLength(count);
}

function getErrors(result: ValidationResult): string[] {
    return result.kind === "ok" ? [] : result.value.map((issue) => issue.message);
}

const emptyOntology: OntologyIR = {
    types: [],
    objectTypes: [],
    linkTypes: [],
    actionTypes: [],
    queryFunctionTypes: [],
};

const minimalObjectType = (overrides?: Partial<OntologyIR["objectTypes"][number]>) => ({
    name: "Employee",
    displayName: "Employee",
    pluralDisplayName: "Employees",
    primaryKey: "employeeId",
    properties: [
        { name: "employeeId", displayName: "Employee ID", type: o.string({}) },
        { name: "name", displayName: "Name", type: o.string({}) },
    ],
    ...overrides,
});

describe("Ontology Validation", () => {
    it("should validate an empty ontology", () => {
        expectOk(validate(emptyOntology));
    });

    it("should validate a simple ontology with object types", () => {
        const ontology: OntologyIR = {
            ...emptyOntology,
            objectTypes: [minimalObjectType()],
        };
        expectOk(validate(ontology));
    });

    describe("Primary Key Validation", () => {
        it("should detect primary key that doesn't reference a property", () => {
            const ontology: OntologyIR = {
                ...emptyOntology,
                objectTypes: [minimalObjectType({ primaryKey: "nonExistent" })],
            };

            const result = validate(ontology);
            expectErr(result, 1);
            expect(getErrors(result)).toContain(
                'Primary key "nonExistent" does not reference a valid property.'
            );
        });

        it("should accept valid primary key reference", () => {
            const ontology: OntologyIR = {
                ...emptyOntology,
                objectTypes: [minimalObjectType({ primaryKey: "employeeId" })],
            };
            expectOk(validate(ontology));
        });
    });

    describe("Title Validation", () => {
        it("should detect a title that doesn't reference a property", () => {
            const ontology: OntologyIR = {
                ...emptyOntology,
                objectTypes: [minimalObjectType({ title: "nonExistent" })],
            };

            const result = validate(ontology);
            expectErr(result, 1);
            expect(getErrors(result)).toContain('Title "nonExistent" does not reference a valid property.');
        });

        it("should accept a valid title property reference", () => {
            const ontology: OntologyIR = {
                ...emptyOntology,
                objectTypes: [minimalObjectType({ title: "name" })],
            };
            expectOk(validate(ontology));
        });
    });

    describe("Duplicate Name Detection", () => {
        it("should detect duplicate object type names", () => {
            const ontology: OntologyIR = {
                ...emptyOntology,
                objectTypes: [minimalObjectType(), minimalObjectType()],
            };

            const result = validate(ontology);
            expectErr(result, 1);
            expect(getErrors(result)).toContain('Duplicate object type name: "Employee".');
        });

        it("should detect duplicate value type names", () => {
            const ontology: OntologyIR = {
                ...emptyOntology,
                types: [
                    { name: "Address", type: o.struct({ fields: [] }) },
                    { name: "Address", type: o.struct({ fields: [] }) },
                ],
            };

            const result = validate(ontology);
            expectErr(result, 1);
            expect(getErrors(result)).toContain('Duplicate value type name: "Address".');
        });

        it("should detect duplicate link type target names for one source object", () => {
            const ontology: OntologyIR = {
                ...emptyOntology,
                objectTypes: [minimalObjectType({ name: "A" }), minimalObjectType({ name: "B" })],
                linkTypes: [
                    {
                        id: "aToB1",
                        source: { objectType: "A", name: "toB", displayName: "To B" },
                        target: { objectType: "B", name: "fromA", displayName: "From A" },
                        foreignKey: "employeeId",
                        cardinality: "many" as const,
                    },
                    {
                        id: "aToB2",
                        source: { objectType: "A", name: "toB2", displayName: "To B Again" },
                        target: { objectType: "B", name: "fromA", displayName: "From A Again" },
                        foreignKey: "employeeId",
                        cardinality: "one" as const,
                    },
                ],
            };

            const result = validate(ontology);
            expectErr(result, 1);
            expect(getErrors(result)).toContain('Duplicate link type target name: "fromA" on "A".');
        });

        it("should detect a duplicate default link id", () => {
            const ontology: OntologyIR = {
                ...emptyOntology,
                objectTypes: [minimalObjectType({ name: "A" }), minimalObjectType({ name: "B" })],
                linkTypes: [
                    {
                        id: "A.b",
                        source: { objectType: "A", name: "toB", displayName: "To B" },
                        target: { objectType: "B", name: "first", displayName: "First" },
                        foreignKey: "employeeId",
                        cardinality: "many" as const,
                    },
                    {
                        source: { objectType: "A", name: "alsoToB", displayName: "Also to B" },
                        target: { objectType: "B", name: "b", displayName: "B" },
                        foreignKey: "name",
                        cardinality: "many" as const,
                    },
                ],
            };

            const result = validate(ontology);
            expectErr(result, 1);
            expect(getErrors(result)).toContain('Duplicate link type id: "A.b".');
        });

        it("should detect duplicate property names within an object type", () => {
            const ontology: OntologyIR = {
                ...emptyOntology,
                objectTypes: [
                    {
                        name: "Employee",
                        displayName: "Employee",
                        pluralDisplayName: "Employees",
                        primaryKey: "id",
                        properties: [
                            { name: "id", displayName: "ID", type: o.string({}) },
                            { name: "id", displayName: "ID Duplicate", type: o.string({}) },
                        ],
                    },
                ],
            };

            const result = validate(ontology);
            expectErr(result, 1);
            expect(getErrors(result)).toContain('Duplicate property name: "id".');
        });

        it("should detect duplicate query function type names and parameters", () => {
            const ontology: OntologyIR = {
                ...emptyOntology,
                queryFunctionTypes: [
                    {
                        name: "search",
                        displayName: "Search",
                        parameters: [
                            { name: "query", displayName: "Query", type: o.string({}) },
                            { name: "query", displayName: "Query duplicate", type: o.string({}) },
                        ],
                        returnType: o.list({ elementType: o.string({}) }),
                    },
                    {
                        name: "search",
                        displayName: "Search duplicate",
                        parameters: [],
                        returnType: o.string({}),
                    },
                ],
            };

            const result = validate(ontology);
            expectErr(result, 2);
            expect(getErrors(result)).toContain('Duplicate query function parameter name: "query".');
            expect(getErrors(result)).toContain('Duplicate query function type name: "search".');
        });
    });

    describe("Link Validation", () => {
        it("should detect link referencing non-existent source object type", () => {
            const ontology: OntologyIR = {
                ...emptyOntology,
                objectTypes: [minimalObjectType()],
                linkTypes: [
                    {
                        id: "badLinkSource",
                        source: {
                            objectType: "NonExistent",
                            name: "missingSource",
                            displayName: "Missing Source",
                        },
                        target: {
                            objectType: "Employee",
                            name: "employee",
                            displayName: "Employee",
                        },
                        foreignKey: "employeeId",
                        cardinality: "one" as const,
                    },
                ],
            };

            const result = validate(ontology);
            expectErr(result, 1);
            expect(getErrors(result)).toContain('Source object type "NonExistent" does not exist.');
        });

        it("should detect link referencing non-existent target object type", () => {
            const ontology: OntologyIR = {
                ...emptyOntology,
                objectTypes: [minimalObjectType()],
                linkTypes: [
                    {
                        id: "badLinkTarget",
                        source: {
                            objectType: "Employee",
                            name: "missingTarget",
                            displayName: "Missing Target",
                        },
                        target: {
                            objectType: "NonExistent",
                            name: "unknown",
                            displayName: "Unknown",
                        },
                        foreignKey: "employeeId",
                        cardinality: "many" as const,
                    },
                ],
            };

            const result = validate(ontology);
            expectErr(result, 1);
            expect(getErrors(result)).toContain('Target object type "NonExistent" does not exist.');
        });

        it("should reject a foreign key that exists only on the target", () => {
            const ontology: OntologyIR = {
                ...emptyOntology,
                objectTypes: [
                    minimalObjectType({
                        name: "Project",
                    }),
                    minimalObjectType({
                        name: "Issue",
                        properties: [
                            {
                                name: "employeeId",
                                displayName: "Employee ID",
                                type: o.string({}),
                            },
                            {
                                name: "projectId",
                                displayName: "Project ID",
                                type: o.string({}),
                            },
                        ],
                    }),
                ],
                linkTypes: [
                    {
                        id: "projectIssues",
                        source: {
                            objectType: "Project",
                            name: "project",
                            displayName: "Project",
                        },
                        target: {
                            objectType: "Issue",
                            name: "issues",
                            displayName: "Issues",
                        },
                        foreignKey: "projectId",
                        cardinality: "many",
                    },
                ],
            };

            const result = validate(ontology);
            expectErr(result, 1);
            expect(getErrors(result)).toContain(
                'Foreign key "projectId" does not exist on source object type "Project" for link "projectIssues".'
            );
        });

        it("should validate links with valid object type references", () => {
            const ontology: OntologyIR = {
                ...emptyOntology,
                objectTypes: [minimalObjectType({ name: "Author" }), minimalObjectType({ name: "Post" })],
                linkTypes: [
                    {
                        id: "authorPosts",
                        source: {
                            objectType: "Author",
                            name: "posts",
                            displayName: "Posts",
                        },
                        target: {
                            objectType: "Post",
                            name: "author",
                            displayName: "Author",
                        },
                        foreignKey: "employeeId",
                        cardinality: "many" as const,
                    },
                ],
            };

            expectOk(validate(ontology));
        });
    });

    describe("Ref Resolution", () => {
        it("should detect unknown value type references in properties", () => {
            const ontology: OntologyIR = {
                ...emptyOntology,
                objectTypes: [
                    {
                        name: "Employee",
                        displayName: "Employee",
                        pluralDisplayName: "Employees",
                        primaryKey: "id",
                        properties: [
                            { name: "id", displayName: "ID", type: o.string({}) },
                            {
                                name: "address",
                                displayName: "Address",
                                type: o.ref({ name: "UnknownType" }),
                            },
                        ],
                    },
                ],
            };

            const result = validate(ontology);
            expectErr(result, 1);
            expect(getErrors(result)).toContain('Unknown value type reference: "UnknownType".');
        });

        it("should detect unknown value type references in query function types", () => {
            const ontology: OntologyIR = {
                ...emptyOntology,
                queryFunctionTypes: [
                    {
                        name: "lookup",
                        displayName: "Lookup",
                        parameters: [
                            {
                                name: "filter",
                                displayName: "Filter",
                                type: o.ref({ name: "MissingFilter" }),
                            },
                        ],
                        returnType: o.ref({ name: "MissingResult" }),
                    },
                ],
            };

            const result = validate(ontology);
            expectErr(result, 2);
            expect(getErrors(result)).toContain('Unknown value type reference: "MissingFilter".');
            expect(getErrors(result)).toContain('Unknown value type reference: "MissingResult".');
        });

        it("should resolve refs to declared value types", () => {
            const ontology: OntologyIR = {
                ...emptyOntology,
                types: [
                    {
                        name: "Address",
                        type: o.struct({
                            fields: [{ name: "city", displayName: "City", type: o.string({}) }],
                        }),
                    },
                ],
                objectTypes: [
                    {
                        name: "Employee",
                        displayName: "Employee",
                        pluralDisplayName: "Employees",
                        primaryKey: "id",
                        properties: [
                            { name: "id", displayName: "ID", type: o.string({}) },
                            {
                                name: "address",
                                displayName: "Address",
                                type: o.ref({ name: "Address" }),
                            },
                        ],
                    },
                ],
            };

            expectOk(validate(ontology));
        });

        it("should detect unknown object type references", () => {
            const ontology: OntologyIR = {
                ...emptyOntology,
                objectTypes: [
                    {
                        name: "Employee",
                        displayName: "Employee",
                        pluralDisplayName: "Employees",
                        primaryKey: "id",
                        properties: [
                            { name: "id", displayName: "ID", type: o.string({}) },
                            {
                                name: "managerId",
                                displayName: "Manager ID",
                                type: o.objectReference({ objectType: "Manager" }),
                            },
                        ],
                    },
                ],
            };

            const result = validate(ontology);
            expectErr(result, 1);
            expect(getErrors(result)).toContain('Unknown object type reference: "Manager".');
        });

        it("should resolve object references to declared object types", () => {
            const ontology: OntologyIR = {
                ...emptyOntology,
                objectTypes: [
                    {
                        name: "Manager",
                        displayName: "Manager",
                        pluralDisplayName: "Managers",
                        primaryKey: "id",
                        properties: [{ name: "id", displayName: "ID", type: o.string({}) }],
                    },
                    {
                        name: "Employee",
                        displayName: "Employee",
                        pluralDisplayName: "Employees",
                        primaryKey: "id",
                        properties: [
                            { name: "id", displayName: "ID", type: o.string({}) },
                            {
                                name: "managerId",
                                displayName: "Manager ID",
                                type: o.objectReference({ objectType: "Manager" }),
                            },
                        ],
                    },
                ],
            };

            expectOk(validate(ontology));
        });
    });

    describe("Attachment Type", () => {
        it("should validate properties with attachment type", () => {
            const ontology: OntologyIR = {
                ...emptyOntology,
                objectTypes: [
                    {
                        name: "Document",
                        displayName: "Document",
                        pluralDisplayName: "Documents",
                        primaryKey: "docId",
                        properties: [
                            { name: "docId", displayName: "Doc ID", type: o.string({}) },
                            { name: "file", displayName: "File", type: o.attachment({}) },
                            {
                                name: "thumbnail",
                                displayName: "Thumbnail",
                                type: o.optional({ type: o.attachment({}) }),
                            },
                        ],
                    },
                ],
            };

            expectOk(validate(ontology));
        });

        it("should validate attachment media type constraints", () => {
            const valid: OntologyIR = {
                ...emptyOntology,
                types: [
                    {
                        name: "Image",
                        type: o.attachment({
                            constraint: {
                                size: { min: 1, max: 10_000_000 },
                                content: o.AttachmentContentConstraint.image({
                                    mediaTypes: ["image/png", "image/jpeg"],
                                    dimensions: {
                                        width: { min: 320, max: 4096 },
                                        height: { min: 320, max: 4096 },
                                    },
                                }),
                            },
                        }),
                    },
                ],
            };
            expectOk(validate(valid));

            const invalid: OntologyIR = {
                ...emptyOntology,
                types: [
                    {
                        name: "Image",
                        type: o.attachment({
                            constraint: {
                                size: { min: 10, max: 1 },
                                content: o.AttachmentContentConstraint.image({
                                    mediaTypes: ["image/avif" as never],
                                    dimensions: {
                                        width: { min: -1 },
                                    },
                                }),
                            },
                        }),
                    },
                ],
            };
            const errors = getErrors(validate(invalid));
            expect(errors).toContain('Unsupported image media type: "image/avif".');
            expect(errors).toContain("Range min must be less than or equal to max.");
            expect(errors).toContain("Range min must be a finite, non-negative number.");
        });

        it("should validate list size bounds", () => {
            const withSize = (size: { min?: number; max?: number }): OntologyIR => ({
                ...emptyOntology,
                types: [{ name: "Tags", type: o.list({ elementType: o.string({}), size }) }],
            });
            expectOk(validate(withSize({})));
            expectOk(validate(withSize({ min: 0 })));
            expectOk(validate(withSize({ min: 2, max: 2 })));
            expectOk(validate(withSize({ max: 5 })));

            expect(getErrors(validate(withSize({ min: 3, max: 1 })))).toEqual([
                "List size min must be less than or equal to max.",
            ]);
            const invalid = validate(withSize({ min: -1, max: 1.5 }));
            expect(getErrors(invalid)).toEqual([
                "List size min must be a non-negative integer.",
                "List size max must be a non-negative integer.",
            ]);
            expect(invalid.kind === "ok" ? [] : invalid.value.map((issue) => issue.path)).toEqual([
                ["types", 0, "type", "size", "min"],
                ["types", 0, "type", "size", "max"],
            ]);
        });
    });

    describe("Action Validation", () => {
        it("should validate action defaults and logic steps", () => {
            const ontology: OntologyIR = {
                ...emptyOntology,
                objectTypes: [
                    {
                        name: "Task",
                        displayName: "Task",
                        pluralDisplayName: "Tasks",
                        primaryKey: "taskId",
                        properties: [
                            { name: "taskId", displayName: "Task ID", type: o.string({}) },
                            { name: "title", displayName: "Title", type: o.string({}) },
                            { name: "updatedAt", displayName: "Updated At", type: o.timestamp({}) },
                        ],
                    },
                ],
                actionTypes: [
                    {
                        name: "createTask",
                        displayName: "Create Task",
                        parameters: [
                            {
                                name: "title",
                                displayName: "Title",
                                type: o.string({}),
                            },
                            {
                                name: "__taskId",
                                displayName: "Task ID",
                                type: o.optional({ type: o.string({}) }),
                                defaultValue: o.Expression.uuid({}),
                            },
                            {
                                name: "__now",
                                displayName: "Now",
                                type: o.optional({ type: o.timestamp({}) }),
                                defaultValue: o.Expression.now({}),
                            },
                        ],
                        logic: [
                            o.ActionLogicStep.createObject({
                                objectType: "Task",
                                values: [
                                    {
                                        property: ["taskId"],
                                        value: o.Expression.inputReference({
                                            name: "__taskId",
                                        }),
                                    },
                                    {
                                        property: ["title"],
                                        value: o.Expression.inputReference({
                                            name: "title",
                                        }),
                                    },
                                    {
                                        property: ["updatedAt"],
                                        value: o.Expression.inputReference({
                                            name: "__now",
                                        }),
                                    },
                                ],
                            }),
                        ],
                    },
                ],
            };

            expectOk(validate(ontology));
        });

        it("should validate value-reference action parameter defaults", () => {
            const ontology: OntologyIR = {
                ...emptyOntology,
                objectTypes: [minimalObjectType()],
                actionTypes: [
                    {
                        name: "updateEmployee",
                        displayName: "Update Employee",
                        parameters: [
                            {
                                name: "employee",
                                displayName: "Employee",
                                type: o.objectReference({ objectType: "Employee" }),
                            },
                            {
                                name: "name",
                                displayName: "Name",
                                type: o.string({}),
                                defaultValue: o.Expression.getAt({
                                    source: o.Expression.lookup({
                                        reference: o.Expression.inputReference({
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
            };

            expectOk(validate(ontology));
        });

        it("should detect incompatible value-reference defaults", () => {
            const ontology: OntologyIR = {
                ...emptyOntology,
                objectTypes: [minimalObjectType()],
                actionTypes: [
                    {
                        name: "updateEmployee",
                        displayName: "Update Employee",
                        parameters: [
                            {
                                name: "employee",
                                displayName: "Employee",
                                type: o.objectReference({ objectType: "Employee" }),
                            },
                            {
                                name: "count",
                                displayName: "Count",
                                type: o.integer({}),
                                defaultValue: o.Expression.getAt({
                                    source: o.Expression.lookup({
                                        reference: o.Expression.inputReference({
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
            };

            expect(getErrors(validate(ontology))).toContain(
                'Default value for "count" is a string, but the parameter is an integer.'
            );
        });

        it("should omit only incompatible defaults, keeping the parameter", () => {
            const ontology: OntologyIR = {
                ...emptyOntology,
                objectTypes: [minimalObjectType()],
                actionTypes: [
                    {
                        name: "updateEmployee",
                        displayName: "Update Employee",
                        parameters: [
                            {
                                name: "employee",
                                displayName: "Employee",
                                type: o.objectReference({ objectType: "Employee" }),
                            },
                            {
                                name: "count",
                                displayName: "Count",
                                type: o.integer({}),
                                defaultValue: o.Expression.getAt({
                                    source: o.Expression.lookup({
                                        reference: o.Expression.inputReference({ name: "employee" }),
                                    }),
                                    path: ["name"],
                                }),
                            },
                        ],
                        logic: [],
                    },
                ],
            };

            const repaired = omitInvalid(ontology);

            expect(repaired.omitted).toEqual([
                {
                    kind: "defaultValue",
                    section: "actionTypes",
                    name: "updateEmployee",
                    parameter: "count",
                    issues: [
                        expect.objectContaining({ code: "IncompatibleDefault", path: ["defaultValue"] }),
                    ],
                },
            ]);
            expect(repaired.issues).toEqual([]);
            expect(repaired.ontology.actionTypes[0]!.parameters[1]).toEqual({
                name: "count",
                displayName: "Count",
                type: o.integer({}),
            });
            expectOk(validate(repaired.ontology));
            expect(omitInvalid(repaired.ontology).ontology).toBe(repaired.ontology);
        });

        const facility = (coordinates: TypeDef) => ({
            ...minimalObjectType({ name: "Facility", primaryKey: "id" }),
            properties: [
                { name: "id", displayName: "ID", type: o.string({}) },
                { name: "coordinates", displayName: "Coordinates", type: o.optional({ type: coordinates }) },
                { name: "employee", displayName: "Employee", type: o.optional({ type: o.string({}) }) },
            ],
        });
        const editFacility = (
            parameter: TypeDef,
            property = "coordinates"
        ): OntologyIR["actionTypes"][number] => ({
            name: "editFacility",
            displayName: "Edit Facility",
            parameters: [
                {
                    name: "facility",
                    displayName: "Facility",
                    type: o.objectReference({ objectType: "Facility" }),
                },
                { name: "value", displayName: "Value", type: parameter },
            ],
            logic: [
                o.ActionLogicStep.updateObject({
                    object: { name: "facility" },
                    values: [{ property: [property], value: o.Expression.inputReference({ name: "value" }) }],
                }),
            ],
        });

        it("should reject action logic that writes a value of the wrong type", () => {
            const result = validate({
                ...emptyOntology,
                objectTypes: [facility(o.geopoint({}))],
                actionTypes: [editFacility(o.string({}))],
            });

            expect(result.kind === "err" && result.value).toEqual([
                expect.objectContaining({
                    message:
                        'Value written to "Facility.coordinates" is a string, but the property is a geopoint.',
                    code: "IncompatibleAssignment",
                    path: ["actionTypes", 0, "logic", 0, "value", "values", 0, "value"],
                }),
            ]);
        });

        it("should accept writes that only differ by optionality, number width or reference keys", () => {
            expectOk(
                validate({
                    ...emptyOntology,
                    objectTypes: [facility(o.double({}))],
                    actionTypes: [editFacility(o.optional({ type: o.integer({}) }))],
                })
            );
            expectOk(
                validate({
                    ...emptyOntology,
                    objectTypes: [minimalObjectType(), facility(o.geopoint({}))],
                    actionTypes: [editFacility(o.objectReference({ objectType: "Employee" }), "employee")],
                })
            );
        });

        it("should omit an action that writes a value of the wrong type, and nothing else", () => {
            const ontology: OntologyIR = {
                ...emptyOntology,
                objectTypes: [facility(o.geopoint({}))],
                actionTypes: [
                    editFacility(o.string({})),
                    { ...editFacility(o.geopoint({})), name: "moveFacility" },
                ],
            };

            const repaired = omitInvalid(ontology);

            expect(repaired.omitted).toEqual([
                {
                    kind: "definition",
                    section: "actionTypes",
                    name: "editFacility",
                    issues: [expect.objectContaining({ code: "IncompatibleAssignment" })],
                },
            ]);
            expect(repaired.ontology.actionTypes.map((action) => action.name)).toEqual(["moveFacility"]);
            expectOk(validate(repaired.ontology));
        });

        it("should omit definitions that depend on an omitted one", () => {
            const ontology: OntologyIR = {
                ...emptyOntology,
                objectTypes: [
                    minimalObjectType(),
                    minimalObjectType({ name: "Broken", primaryKey: "missing" }),
                ],
                linkTypes: [
                    {
                        id: "brokenEmployee",
                        source: { objectType: "Broken", name: "employee", displayName: "Employee" },
                        target: { objectType: "Employee", name: "broken", displayName: "Broken" },
                        foreignKey: "name",
                        cardinality: "one",
                    },
                ],
                actionTypes: [
                    {
                        name: "deleteBroken",
                        displayName: "Delete Broken",
                        parameters: [
                            {
                                name: "broken",
                                displayName: "Broken",
                                type: o.objectReference({ objectType: "Broken" }),
                            },
                        ],
                        logic: [o.ActionLogicStep.deleteObject({ object: { name: "broken" } })],
                    },
                ],
            };

            const repaired = omitInvalid(ontology);

            expect(repaired.omitted.map(({ kind, section, name }) => ({ kind, section, name }))).toEqual([
                { kind: "definition", section: "objectTypes", name: "Broken" },
                { kind: "definition", section: "linkTypes", name: "brokenEmployee" },
                { kind: "definition", section: "actionTypes", name: "deleteBroken" },
            ]);
            expect(repaired.issues).toEqual([]);
            expect(repaired.ontology.objectTypes.map((type) => type.name)).toEqual(["Employee"]);
            expectOk(validate(repaired.ontology));
        });

        it("should accept a list of object references as an action target", () => {
            const ontology: OntologyIR = {
                ...emptyOntology,
                objectTypes: [minimalObjectType()],
                actionTypes: [
                    {
                        name: "deleteEmployees",
                        displayName: "Delete Employees",
                        parameters: [
                            {
                                name: "employees",
                                displayName: "Employees",
                                type: o.list({ elementType: o.objectReference({ objectType: "Employee" }) }),
                            },
                        ],
                        logic: [o.ActionLogicStep.deleteObject({ object: { name: "employees" } })],
                    },
                ],
            };

            expectOk(validate(ontology));
        });

        it("should reject a list of non-references as an action target", () => {
            const ontology: OntologyIR = {
                ...emptyOntology,
                objectTypes: [minimalObjectType()],
                actionTypes: [
                    {
                        name: "deleteEmployees",
                        displayName: "Delete Employees",
                        parameters: [
                            {
                                name: "ids",
                                displayName: "IDs",
                                type: o.list({ elementType: o.string({}) }),
                            },
                        ],
                        logic: [o.ActionLogicStep.deleteObject({ object: { name: "ids" } })],
                    },
                ],
            };

            expect(getErrors(validate(ontology))).toContain(
                'Action target parameter "ids" must be an object reference or a list of object references.'
            );
        });

        it("should detect invalid action parameter references", () => {
            const ontology: OntologyIR = {
                ...emptyOntology,
                objectTypes: [minimalObjectType()],
                actionTypes: [
                    {
                        name: "renameEmployee",
                        displayName: "Rename Employee",
                        parameters: [
                            {
                                name: "employee",
                                displayName: "Employee",
                                type: o.objectReference({ objectType: "Employee" }),
                            },
                        ],
                        logic: [
                            o.ActionLogicStep.updateObject({
                                object: {
                                    name: "missing",
                                },
                                values: [],
                            }),
                        ],
                    },
                ],
            };

            const result = validate(ontology);
            expectErr(result, 1);
            expect(getErrors(result)).toContain('Unknown action parameter: "missing".');
        });

        it("validates map expressions with scoped element references", () => {
            const entryType = o.struct({
                fields: [
                    {
                        name: "code",
                        displayName: "Code",
                        type: o.string({}),
                    },
                ],
            });
            const ontology: OntologyIR = {
                ...emptyOntology,
                objectTypes: [
                    {
                        name: "Record",
                        displayName: "Record",
                        pluralDisplayName: "Records",
                        primaryKey: "id",
                        properties: [
                            {
                                name: "id",
                                displayName: "ID",
                                type: o.string({}),
                            },
                            {
                                name: "entries",
                                displayName: "Entries",
                                type: o.list({
                                    elementType: o.struct({
                                        fields: [
                                            {
                                                name: "renamedCode",
                                                displayName: "Renamed code",
                                                type: o.string({}),
                                            },
                                        ],
                                    }),
                                }),
                            },
                        ],
                    },
                ],
                actionTypes: [
                    {
                        name: "createRecord",
                        displayName: "Create record",
                        parameters: [
                            {
                                name: "entries",
                                displayName: "Entries",
                                type: o.list({
                                    elementType: entryType,
                                }),
                            },
                        ],
                        logic: [
                            o.ActionLogicStep.createObject({
                                objectType: "Record",
                                values: [
                                    {
                                        property: ["entries"],
                                        value: o.Expression.map({
                                            source: o.Expression.inputReference({
                                                name: "entries",
                                            }),
                                            binding: "entry",
                                            body: o.Expression.struct({
                                                fields: [
                                                    {
                                                        name: "renamedCode",
                                                        value: o.Expression.getAt({
                                                            source: o.Expression.localReference({
                                                                name: "entry",
                                                            }),
                                                            path: ["code"],
                                                        }),
                                                    },
                                                ],
                                            }),
                                        }),
                                    },
                                ],
                            }),
                        ],
                    },
                ],
            };

            expectOk(validate(ontology));
        });

        it("rejects invalid map sources and local references", () => {
            const ontology: OntologyIR = {
                ...emptyOntology,
                objectTypes: [
                    {
                        name: "Record",
                        displayName: "Record",
                        pluralDisplayName: "Records",
                        primaryKey: "id",
                        properties: [
                            {
                                name: "id",
                                displayName: "ID",
                                type: o.string({}),
                            },
                        ],
                    },
                ],
                actionTypes: [
                    {
                        name: "createRecord",
                        displayName: "Create record",
                        parameters: [
                            {
                                name: "title",
                                displayName: "Title",
                                type: o.string({}),
                            },
                        ],
                        logic: [
                            o.ActionLogicStep.createObject({
                                objectType: "Record",
                                values: [
                                    {
                                        property: ["id"],
                                        value: o.Expression.map({
                                            source: o.Expression.inputReference({
                                                name: "title",
                                            }),
                                            binding: "entry",
                                            body: o.Expression.localReference({
                                                name: "missing",
                                            }),
                                        }),
                                    },
                                ],
                            }),
                        ],
                    },
                ],
            };

            const errors = getErrors(validate(ontology));
            expect(errors).toContain("Map source must be a list.");
            expect(errors).toContain('Unknown lexical binding "missing".');
        });
    });

    describe("Literal Expression", () => {
        it("should validate an action with a literal default value", () => {
            const ontology: OntologyIR = {
                ...emptyOntology,
                objectTypes: [
                    {
                        name: "Task",
                        displayName: "Task",
                        pluralDisplayName: "Tasks",
                        primaryKey: "taskId",
                        properties: [
                            { name: "taskId", displayName: "Task ID", type: o.string({}) },
                            { name: "status", displayName: "Status", type: o.string({}) },
                        ],
                    },
                ],
                actionTypes: [
                    {
                        name: "createTask",
                        displayName: "Create Task",
                        parameters: [
                            {
                                name: "taskId",
                                displayName: "Task ID",
                                type: o.string({}),
                                defaultValue: o.Expression.uuid({}),
                            },
                            {
                                name: "status",
                                displayName: "Status",
                                type: o.string({}),
                                defaultValue: o.Expression.literal({ value: "open" }),
                            },
                        ],
                        logic: [
                            o.ActionLogicStep.createObject({
                                objectType: "Task",
                                values: [
                                    {
                                        property: ["taskId"],
                                        value: o.Expression.inputReference({ name: "taskId" }),
                                    },
                                    {
                                        property: ["status"],
                                        value: o.Expression.inputReference({ name: "status" }),
                                    },
                                ],
                            }),
                        ],
                    },
                ],
            };

            expectOk(validate(ontology));
        });

        it("should validate literal expressions in property assignments", () => {
            const ontology: OntologyIR = {
                ...emptyOntology,
                objectTypes: [
                    {
                        name: "Task",
                        displayName: "Task",
                        pluralDisplayName: "Tasks",
                        primaryKey: "taskId",
                        properties: [
                            { name: "taskId", displayName: "Task ID", type: o.string({}) },
                            { name: "status", displayName: "Status", type: o.string({}) },
                        ],
                    },
                ],
                actionTypes: [
                    {
                        name: "createTask",
                        displayName: "Create Task",
                        parameters: [
                            {
                                name: "taskId",
                                displayName: "Task ID",
                                type: o.string({}),
                            },
                        ],
                        logic: [
                            o.ActionLogicStep.createObject({
                                objectType: "Task",
                                values: [
                                    {
                                        property: ["taskId"],
                                        value: o.Expression.inputReference({ name: "taskId" }),
                                    },
                                    {
                                        property: ["status"],
                                        value: o.Expression.literal({ value: "open" }),
                                    },
                                ],
                            }),
                        ],
                    },
                ],
            };

            expectOk(validate(ontology));
        });
    });

    describe("Context Validation", () => {
        const userObjectType = {
            name: "User",
            displayName: "User",
            pluralDisplayName: "Users",
            primaryKey: "id",
            properties: [{ name: "id", displayName: "ID", type: o.string({}) }],
        };

        it("validates context.user references in action logic", () => {
            const ontology: OntologyIR = {
                ...emptyOntology,
                context: {
                    type: o.struct({
                        fields: [
                            {
                                name: "user",
                                displayName: "User",
                                type: o.objectReference({ objectType: "User" }),
                            },
                        ],
                    }),
                },
                objectTypes: [
                    userObjectType,
                    {
                        name: "Task",
                        displayName: "Task",
                        pluralDisplayName: "Tasks",
                        primaryKey: "id",
                        properties: [
                            { name: "id", displayName: "ID", type: o.string({}) },
                            {
                                name: "createdBy",
                                displayName: "Created by",
                                type: o.objectReference({ objectType: "User" }),
                            },
                        ],
                    },
                ],
                actionTypes: [
                    {
                        name: "createTask",
                        displayName: "Create task",
                        parameters: [],
                        logic: [
                            o.ActionLogicStep.createObject({
                                objectType: "Task",
                                values: [
                                    {
                                        property: ["id"],
                                        value: o.Expression.literal({
                                            value: "task-1",
                                        }),
                                    },
                                    {
                                        property: ["createdBy"],
                                        value: o.Expression.contextReference({
                                            name: "user",
                                        }),
                                    },
                                ],
                            }),
                        ],
                    },
                ],
            };

            expectOk(validate(ontology));
        });

        it("allows context.user to optionally reference any object type", () => {
            expectOk(
                validate({
                    ...emptyOntology,
                    objectTypes: [
                        {
                            name: "Membership",
                            displayName: "Membership",
                            pluralDisplayName: "Memberships",
                            primaryKey: "id",
                            properties: [
                                {
                                    name: "id",
                                    displayName: "ID",
                                    type: o.string({}),
                                },
                            ],
                        },
                    ],
                    context: {
                        type: o.struct({
                            fields: [
                                {
                                    name: "user",
                                    displayName: "User",
                                    type: o.optional({
                                        type: o.objectReference({
                                            objectType: "Membership",
                                        }),
                                    }),
                                },
                            ],
                        }),
                    },
                })
            );
        });

        it("allows an ordinary declared string context.user", () => {
            const result = validate({
                ...emptyOntology,
                context: {
                    type: o.struct({
                        fields: [
                            {
                                name: "user",
                                displayName: "User",
                                type: o.string({}),
                            },
                        ],
                    }),
                },
            });

            expectOk(result);
        });
    });

    describe("Blog Example", () => {
        it("should validate the blog example ontology", async () => {
            const { default: blogOntology } = await import("../examples/blog.js");
            expectOk(validate(blogOntology));
        });
    });

    describe("Ontology Ontology", () => {
        it("should validate the ontology ontology (self-describing)", async () => {
            const { default: ontologyOntology } = await import("../meta/ontology.js");
            expectOk(validate(ontologyOntology));
        });

        it("should contain ObjectType, ValueType, LinkType, and ActionType as object types", async () => {
            const { default: ontologyOntology } = await import("../meta/ontology.js");
            const objectTypeNames = ontologyOntology.objectTypes.map((ot) => ot.name);
            expect(objectTypeNames).toContain("ObjectType");
            expect(objectTypeNames).toContain("ValueType");
            expect(objectTypeNames).toContain("LinkType");
            expect(objectTypeNames).toContain("ActionType");
        });

        it("should have links from LinkType to ObjectType for source and target metadata", async () => {
            const { default: ontologyOntology } = await import("../meta/ontology.js");
            const sourceNames = ontologyOntology.linkTypes.map((lt) => lt.source.name);
            expect(sourceNames).toContain("outgoingLinkTypes");
            expect(sourceNames).toContain("incomingLinkTypes");

            const targetNames = ontologyOntology.linkTypes.map((lt) => lt.target.name);
            expect(targetNames).toContain("source");
            expect(targetNames).toContain("target");
        });
    });
});

it("accepts primary-key defaults for object references without coercing keys or interchanging named references", () => {
    const key = { name: "id", displayName: "ID", type: o.string({}) };
    const objects = ["Project", "Person"].map((name) => ({
        name,
        displayName: name,
        pluralDisplayName: name,
        primaryKey: "id",
        properties: [key],
    }));
    const definition = (source: TypeDef): OntologyIR => ({
        ...emptyOntology,
        objectTypes: objects,
        actionTypes: [
            {
                name: "edit",
                displayName: "Edit",
                logic: [],
                parameters: [
                    { name: "stored", displayName: "Stored key", type: source },
                    {
                        name: "project",
                        displayName: "Project",
                        type: o.optional({ type: o.objectReference({ objectType: "Project" }) }),
                        defaultValue: o.Expression.inputReference({ name: "stored" }),
                    },
                ],
            },
        ],
    });
    expectOk(validate(definition(o.string({}))));
    expectErr(validate(definition(o.integer({}))));
    expectErr(validate(definition(o.objectReference({ objectType: "Person" }))));
});
