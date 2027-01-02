import { describe, expect, it } from "vitest";
import { stringChoices } from "../ir/choices.js";
import { TypeDef as Type, AttachmentContentConstraint, Expression } from "../ir/generated/builders.js";
import { generateConstants } from "./constants.js";
import { generateTypeDefinitions, generateTypes } from "./types.js";
import type { OntologyIR } from "../ir/generated/types.js";

describe("generateTypes", () => {
    it.each(["Scan", "ScanInput"])("keeps the scan call input distinct from a named %s", (name) => {
        const output = generateTypes({
            objectTypes: [],
            linkTypes: [],
            actionTypes: [],
            types: [{ name, type: Type.attachment({}) }],
            functions: [
                {
                    name: "scan",
                    displayName: "Scan",
                    parameters: [{ name: "page", displayName: "Page", type: Type.reference({ name }) }],
                    returnType: Type.string({}),
                },
            ],
        });
        const aliases = [...output.matchAll(/export type (\w+) =/g)].map((match) => match[1]);
        expect(new Set(aliases).size).toBe(aliases.length);
        expect(output).toContain(`page: ${name};`);
        expect(output).toContain(`page: ${name}Input;`);
        expect(output).toContain("inputParameters: ScanInput2;");
    });

    it("separates binary action and function inputs from canonical parameters and return values", () => {
        const ir: OntologyIR = {
            objectTypes: [],
            linkTypes: [],
            functions: [
                {
                    name: "scan",
                    displayName: "Scan",
                    parameters: [
                        { name: "bundle", displayName: "Bundle", type: Type.reference({ name: "Bundle" }) },
                        {
                            name: "cover",
                            displayName: "Cover",
                            type: Type.optional({ type: Type.attachment({}) }),
                        },
                    ],
                    returnType: Type.attachment({}),
                },
            ],
            types: [
                {
                    name: "Bundle",
                    type: Type.struct({
                        fields: [
                            {
                                name: "files",
                                displayName: "Files",
                                type: Type.list({ elementType: Type.attachment({}) }),
                            },
                            {
                                name: "label",
                                displayName: "Label",
                                type: Type.struct({
                                    fields: [{ name: "id", displayName: "ID", type: Type.string({}) }],
                                }),
                            },
                        ],
                    }),
                },
            ],
            actionTypes: [
                {
                    name: "upload",
                    displayName: "Upload",

                    parameters: [
                        { name: "bundle", displayName: "Bundle", type: Type.reference({ name: "Bundle" }) },
                        {
                            name: "encrypted",
                            displayName: "Encrypted",
                            type: Type.encrypted({ type: Type.attachment({}) }),
                        },
                    ],
                    returnType: Type.attachment({}),
                },
            ],
        };
        const output = generateTypes(ir);
        expect(output).toContain("export type BundleInput");
        expect(output).toContain("files: Array<v.attachment | Blob>");
        expect(output).toContain("bundle: BundleInput");
        expect(output).toContain("inputParameters: UploadInput");
        expect(output).toContain("export type UploadReturn = v.attachment;");
        expect(output).toContain("encrypted: v.Encrypted<v.attachment>");
        const canonical = output.slice(
            output.indexOf("export type UploadParameters"),
            output.indexOf("export type UploadInput")
        );
        expect(canonical).toContain("bundle: Bundle");
        expect(canonical).not.toContain("Blob");
        expect(output).toContain("inputParameters: ScanInput");
        expect(output).toContain("export type ScanReturn = v.attachment;");
        const parameters = output.slice(
            output.indexOf("export type ScanParameters"),
            output.indexOf("export type ScanInput")
        );
        expect(parameters).toContain("bundle: Bundle;");
        expect(parameters).toContain("cover?: v.attachment | undefined;");
        const input = output.slice(output.indexOf("export type ScanInput"));
        expect(input).toContain("bundle: BundleInput;");
        expect(input).toContain("cover?: v.attachment | Blob | undefined;");
    });
    it("generates type-only struct definitions with ontology values imports", () => {
        const ontology: Pick<OntologyIR, "types"> = {
            types: [
                {
                    name: "Address",
                    type: {
                        kind: "struct",
                        value: {
                            fields: [
                                { name: "city", displayName: "City", type: Type.string({}) },
                                {
                                    name: "zip",
                                    displayName: "ZIP",
                                    type: Type.optional({ type: Type.string({}) }),
                                },
                            ],
                        },
                    },
                },
            ],
        };

        expect(generateTypeDefinitions(ontology)).toMatchInlineSnapshot(`
          "import * as v from "@party-stack/ontology-spec/values";

          export type Address = {
                  city: string;
                  zip?: string;
              };"
        `);
    });

    it("renders ontology value primitives", () => {
        const ontology: Pick<OntologyIR, "types"> = {
            types: [
                { name: "CreatedAt", type: Type.timestamp({}) },
                { name: "File", type: Type.attachment({}) },
                {
                    name: "Image",
                    type: Type.attachment({
                        constraint: {
                            content: AttachmentContentConstraint.image({
                                mediaTypes: ["image/png", "image/jpeg"],
                            }),
                        },
                    }),
                },
                {
                    name: "AnyImage",
                    type: Type.attachment({
                        constraint: {
                            content: AttachmentContentConstraint.image({}),
                        },
                    }),
                },
            ],
        };

        expect(generateTypeDefinitions(ontology)).toContain("export type CreatedAt = v.timestamp;");
        expect(generateTypeDefinitions(ontology)).toContain("export type File = v.attachment;");
        expect(generateTypeDefinitions(ontology)).toContain(
            'export type Image = v.attachment<"image/png" | "image/jpeg">;'
        );
        expect(generateTypeDefinitions(ontology)).toContain(
            'export type AnyImage = v.attachment<"image/bmp" | "image/tiff" | "image/nitf" | "image/jp2" | "image/jpeg" | "image/png" | "image/gif" | "image/svg+xml" | "image/webp">;'
        );
    });

    it("generates runtime options separately from named string enum types", () => {
        const ontology: Pick<OntologyIR, "types"> = {
            types: [
                {
                    name: "Status",
                    description: "A workflow status.",
                    type: Type.string({
                        ...stringChoices([
                            { value: "open", label: "Open" },
                            { value: "closed", label: "Closed" },
                        ]),
                    }),
                },
                {
                    name: "StatusHolder",
                    type: Type.struct({
                        fields: [
                            {
                                name: "status",
                                displayName: "Status",
                                type: Type.reference({ name: "Status" }),
                            },
                        ],
                    }),
                },
                {
                    name: "Priority",
                    type: Type.string({
                        ...stringChoices([{ value: "high", label: "High" }]),
                    }),
                },
            ],
        };

        const constants = generateConstants(ontology);
        expect(constants).toContain("export const StatusOptions =");
        expect(constants).toContain('"value":"open","label":"Open"');
        expect(constants).toMatch(/StatusOptions[\s\S]+as const;\n\nexport const PriorityOptions/);
        expect(constants).not.toContain("export type Status");

        const types = generateTypeDefinitions(ontology);
        expect(types).toContain('export type Status = "open" | "closed";');
        expect(types).not.toContain("StatusOptions");
    });

    it("requires object type context to generate object references", () => {
        const ontology: Pick<OntologyIR, "types"> = {
            types: [{ name: "UserRef", type: Type.objectReference({ objectType: "User" }) }],
        };

        expect(() => generateTypeDefinitions(ontology)).toThrow(
            'Cannot generate object reference type for unknown object type "User".'
        );
    });

    it("generates object references as referenced primary key types", () => {
        const ontology: OntologyIR = {
            types: [],
            objectTypes: [
                {
                    name: "User",
                    displayName: "User",
                    pluralDisplayName: "Users",
                    primaryKey: "userId",
                    properties: [
                        { name: "userId", displayName: "User ID", type: Type.string({}) },
                        { name: "name", displayName: "Name", type: Type.string({}) },
                    ],
                },
                {
                    name: "Task",
                    displayName: "Task",
                    pluralDisplayName: "Tasks",
                    primaryKey: "taskId",
                    properties: [
                        { name: "taskId", displayName: "Task ID", type: Type.string({}) },
                        {
                            name: "assigneeId",
                            displayName: "Assignee ID",
                            type: Type.objectReference({ objectType: "User" }),
                        },
                    ],
                },
            ],
            linkTypes: [],
            actionTypes: [],
            functions: [],
        };

        const output = generateTypes(ontology, { outputTypeName: "TestOntology" });

        expect(output).toContain("export type Task = {");
        expect(output).toContain("assigneeId: string;");
        expect(output).not.toContain("ObjectReferenceTypeDef");
    });

    it("generates each object type's links with their target and cardinality", () => {
        const objectType = (name: string) => ({
            name,
            displayName: name,
            pluralDisplayName: `${name}s`,
            primaryKey: "id",
            properties: [{ name: "id", displayName: "ID", type: Type.string({}) }],
        });
        const side = (objectType: string, name: string) => ({ objectType, name, displayName: name });
        const ontology: OntologyIR = {
            types: [],
            objectTypes: [objectType("Task"), objectType("Project"), objectType("Employee")],
            linkTypes: [
                {
                    source: side("Task", "tasks"),
                    target: side("Project", "project"),
                    foreignKey: "projectId",
                    cardinality: "many",
                },
                {
                    source: side("Project", "managedProject"),
                    target: side("Employee", "manager"),
                    foreignKey: "managerId",
                    cardinality: "one",
                },
                // Two links named `owner` on Task: neither is generated.
                {
                    source: side("Task", "a"),
                    target: side("Employee", "owner"),
                    foreignKey: "a",
                    cardinality: "many",
                },
                {
                    source: side("Task", "b"),
                    target: side("Employee", "owner"),
                    foreignKey: "b",
                    cardinality: "many",
                },
            ],
            actionTypes: [],
            functions: [],
        };

        const output = generateTypes(ontology, { outputTypeName: "TestOntology" }).replace(/\s+/g, " ");

        expect(output).toContain(
            'linkTypes: { Task: { project: { objectType: "Project"; cardinality: "one" }; }; ' +
                'Project: { tasks: { objectType: "Task"; cardinality: "many" }; ' +
                'manager: { objectType: "Employee"; cardinality: "one" }; }; ' +
                'Employee: { managedProject: { objectType: "Project"; cardinality: "one" }; ' +
                'a: { objectType: "Task"; cardinality: "many" }; b: { objectType: "Task"; cardinality: "many" }; }; };'
        );
        expect(generateTypes({ ...ontology, linkTypes: [] })).toContain("linkTypes: Record<never, never>");
    });

    it("generates action parameter types", () => {
        const ontology: OntologyIR = {
            types: [],
            objectTypes: [
                {
                    name: "Author",
                    displayName: "Author",
                    pluralDisplayName: "Authors",
                    primaryKey: "authorId",
                    properties: [
                        { name: "authorId", displayName: "Author ID", type: Type.string({}) },
                        { name: "name", displayName: "Name", type: Type.string({}) },
                    ],
                },
            ],
            linkTypes: [],
            actionTypes: [
                {
                    name: "createPost",
                    checks: [
                        { test: Expression.literal({ value: true }), code: "AlreadyPublished" },
                        { test: Expression.literal({ value: true }), code: "Closed" },
                        { test: Expression.literal({ value: true }) },
                    ],
                    displayName: "Create Post",
                    parameters: [
                        {
                            name: "author",
                            displayName: "Author",
                            type: Type.objectReference({ objectType: "Author" }),
                        },
                        {
                            name: "status",
                            displayName: "Status",
                            type: Type.string({
                                ...stringChoices([{ value: "draft" }, { value: "published" }]),
                            }),
                        },
                        {
                            name: "postId",
                            displayName: "Post ID",
                            type: Type.string({}),
                            defaultValue: Expression.uuid({}),
                        },
                    ],
                },
            ],
            functions: [],
        };

        const output = generateTypes(ontology, { outputTypeName: "TestOntology" });

        expect(output).toContain("export type CreatePostParameters = {");
        expect(output).toContain("author: string;");
        expect(output).toContain('status: "draft" | "published";');
        expect(output).toContain("postId?: string;");
        expect(output).toContain("actionTypes: {");
        expect(output).toContain("createPost: {");
        expect(output).toContain("parameters: CreatePostParameters;");
        expect(output).toContain('errorCode: "AlreadyPublished" | "Closed";');
        expect(output).toContain("export type TestOntology = {");
    });

    it("allows null for optional action parameters without adding null to defaulted required parameters", () => {
        const ontology: OntologyIR = {
            types: [],
            objectTypes: [],
            linkTypes: [],
            actionTypes: [
                {
                    name: "reopenTask",
                    displayName: "Reopen Task",
                    parameters: [
                        {
                            name: "completedAt",
                            displayName: "Completed At",
                            type: Type.optional({ type: Type.timestamp({}) }),
                        },
                        {
                            name: "taskId",
                            displayName: "Task ID",
                            type: Type.string({}),
                            defaultValue: Expression.uuid({}),
                        },
                    ],
                },
            ],
            functions: [],
        };

        const output = generateTypes(ontology, { outputTypeName: "TestOntology" });

        expect(output).toContain("completedAt?: v.timestamp | null;");
        expect(output).toContain("taskId?: string;");
        expect(output).not.toContain("taskId?: string | null;");
    });

    it("quotes invalid action parameter and action names", () => {
        const ontology: OntologyIR = {
            types: [],
            objectTypes: [],
            linkTypes: [],
            actionTypes: [
                {
                    name: "create-task",
                    displayName: "Create Task",
                    parameters: [
                        {
                            name: "__uuid_9131b78a-d4a1-443b-9fca-a3f70c2355ef",
                            displayName: "Generated UUID 1",
                            type: Type.string({}),
                            defaultValue: Expression.uuid({}),
                        },
                    ],
                },
            ],
            functions: [],
        };

        const output = generateTypes(ontology, { outputTypeName: "TestOntology" });

        expect(output).toContain('"__uuid_9131b78a-d4a1-443b-9fca-a3f70c2355ef"?: string;');
        expect(output).toContain('"create-task": {');
    });

    it("generates function parameter and return types", () => {
        const ontology: OntologyIR = {
            types: [],
            objectTypes: [],
            linkTypes: [],
            actionTypes: [],
            functions: [
                {
                    name: "searchPosts",
                    displayName: "Search Posts",
                    parameters: [
                        { name: "query", displayName: "Query", type: Type.string({}) },
                        {
                            name: "limit",
                            displayName: "Limit",
                            type: Type.optional({ type: Type.integer({}) }),
                        },
                    ],
                    returnType: Type.list({ elementType: Type.string({}) }),
                },
            ],
        };

        const output = generateTypes(ontology, { outputTypeName: "TestOntology" });

        expect(output).toContain("export type SearchPostsParameters = {");
        expect(output).toContain("query: string;");
        expect(output).toContain("limit?: v.integer | undefined;");
        expect(output).toContain("export type SearchPostsReturn = Array<string>;");
        expect(output).toContain("functions: {");
        expect(output).toContain("searchPosts: {");
        expect(output).toContain("parameters: SearchPostsParameters;");
        expect(output).toContain("returnType: SearchPostsReturn;");
    });
});
