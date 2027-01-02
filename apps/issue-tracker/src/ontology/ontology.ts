// Auto-generated file - do not edit manually

import type { IssueTrackerOntology as Definition } from "./generated/types.js";
import type { OntologyIR, TypedOntology } from "@party-stack/ontology";
const ontology: OntologyIR = {
    types: [],
    objectTypes: [
        {
            name: "Issue",
            displayName: "Issue",
            pluralDisplayName: "Issues",
            primaryKey: "issueId",
            title: "issueTitle",
            icon: {
                name: "ticket",
                meta: {
                    blueprint: {
                        name: "issue",
                    },
                },
            },
            color: "#2D72D2",
            properties: [
                {
                    name: "issueCompletedAt",
                    displayName: "Issue Completed At",
                    type: {
                        kind: "optional",
                        value: {
                            type: {
                                kind: "timestamp",
                                value: {},
                            },
                        },
                    },
                    description:
                        "Timestamp when the issue entered the Completed state; empty while the issue is not completed.",
                },
                {
                    name: "issueStatus",
                    displayName: "Issue Status",
                    type: {
                        kind: "optional",
                        value: {
                            type: {
                                kind: "string",
                                value: {},
                            },
                        },
                    },
                    description:
                        "Current workflow state of the issue: Open, In Progress, Waiting, or Completed.",
                },
                {
                    name: "issueUpdatedAt",
                    displayName: "Issue Updated At",
                    type: {
                        kind: "optional",
                        value: {
                            type: {
                                kind: "timestamp",
                                value: {},
                            },
                        },
                    },
                    description: "Timestamp of the most recent update made to the issue.",
                },
                {
                    name: "issueId",
                    displayName: "Issue ID",
                    type: {
                        kind: "string",
                        value: {},
                    },
                    description: "Stable system-generated identifier for an issue.",
                },
                {
                    name: "issueLabels",
                    displayName: "Issue Labels",
                    type: {
                        kind: "optional",
                        value: {
                            type: {
                                kind: "list",
                                value: {
                                    elementType: {
                                        kind: "string",
                                        value: {},
                                    },
                                },
                            },
                        },
                    },
                },
                {
                    name: "createdBy",
                    displayName: "Created by",
                    type: {
                        kind: "optional",
                        value: {
                            type: {
                                kind: "string",
                                value: {},
                            },
                        },
                    },
                },
                {
                    name: "issueTitle",
                    displayName: "Issue Title",
                    type: {
                        kind: "optional",
                        value: {
                            type: {
                                kind: "string",
                                value: {},
                            },
                        },
                    },
                    description:
                        "Short, human-readable summary used to identify the issue in lists and workflows.",
                },
                {
                    name: "assignee",
                    displayName: "Assignee",
                    type: {
                        kind: "optional",
                        value: {
                            type: {
                                kind: "string",
                                value: {},
                            },
                        },
                    },
                },
                {
                    name: "issueAttachments",
                    displayName: "Issue Attachments",
                    type: {
                        kind: "optional",
                        value: {
                            type: {
                                kind: "list",
                                value: {
                                    elementType: {
                                        kind: "attachment",
                                        value: {
                                            meta: {
                                                foundry: {
                                                    kind: "attachment",
                                                },
                                            },
                                            checks: [
                                                {
                                                    test: {
                                                        kind: "in",
                                                        value: {
                                                            left: {
                                                                kind: "metadata",
                                                                value: {
                                                                    field: "type",
                                                                    expression: {
                                                                        kind: "inputReference",
                                                                        value: { name: "value" },
                                                                    },
                                                                },
                                                            },
                                                            right: {
                                                                kind: "literal",
                                                                value: { value: ["image/png", "image/jpeg"] },
                                                            },
                                                        },
                                                    },
                                                },
                                            ],
                                        },
                                    },
                                },
                            },
                        },
                    },
                    description: "Files that provide supporting material or evidence for the issue.",
                },
                {
                    name: "projectId",
                    displayName: "Project ID",
                    type: {
                        kind: "optional",
                        value: {
                            type: {
                                kind: "string",
                                value: {},
                            },
                        },
                    },
                    description: "Identifier of the optional project that groups this issue.",
                },
                {
                    name: "issueCreatedAt",
                    displayName: "Issue Created At",
                    type: {
                        kind: "optional",
                        value: {
                            type: {
                                kind: "timestamp",
                                value: {},
                            },
                        },
                    },
                    description: "Timestamp when the issue was created through the operational workflow.",
                },
                {
                    name: "issueDescription",
                    displayName: "Issue Description",
                    type: {
                        kind: "optional",
                        value: {
                            type: {
                                kind: "string",
                                value: {},
                            },
                        },
                    },
                    description:
                        "Detailed context, requirements, or notes explaining the work represented by the issue.",
                },
            ],
            description:
                "A tracked unit of work that can optionally belong to a project and progress through a simple status lifecycle.",
        },
        {
            name: "Project",
            displayName: "Project",
            pluralDisplayName: "Projects",
            primaryKey: "projectId",
            title: "projectTitle",
            icon: {
                name: "project",
                meta: {
                    blueprint: {
                        name: "projects",
                    },
                },
            },
            color: "#2D72D2",
            properties: [
                {
                    name: "projectUpdatedAt",
                    displayName: "Project Updated At",
                    type: {
                        kind: "optional",
                        value: {
                            type: {
                                kind: "timestamp",
                                value: {},
                            },
                        },
                    },
                    description: "Timestamp of the most recent update made to the project.",
                },
                {
                    name: "projectDescription",
                    displayName: "Project Description",
                    type: {
                        kind: "optional",
                        value: {
                            type: {
                                kind: "string",
                                value: {},
                            },
                        },
                    },
                    description: "Summary of the project's purpose, scope, or intended outcome.",
                },
                {
                    name: "projectColor",
                    displayName: "Project Color",
                    type: {
                        kind: "optional",
                        value: {
                            type: {
                                kind: "string",
                                value: {},
                            },
                        },
                    },
                    description:
                        "Display color used to visually distinguish the project, stored as a hexadecimal color value such as #2D72D2.",
                },
                {
                    name: "projectId",
                    displayName: "Project ID",
                    type: {
                        kind: "string",
                        value: {},
                    },
                    description: "Stable system-generated identifier for a project.",
                },
                {
                    name: "projectCreatedAt",
                    displayName: "Project Created At",
                    type: {
                        kind: "optional",
                        value: {
                            type: {
                                kind: "timestamp",
                                value: {},
                            },
                        },
                    },
                    description: "Timestamp when the project was created through the operational workflow.",
                },
                {
                    name: "projectTitle",
                    displayName: "Project Title",
                    type: {
                        kind: "optional",
                        value: {
                            type: {
                                kind: "string",
                                value: {},
                            },
                        },
                    },
                    description: "Short, human-readable name used to identify the project.",
                },
            ],
            description:
                "A collection of related issues organized around a shared objective or body of work.",
        },
        {
            name: "User",
            displayName: "User",
            pluralDisplayName: "Users",
            primaryKey: "id",
            properties: [
                {
                    name: "id",
                    displayName: "ID",
                    type: {
                        kind: "string",
                        value: {},
                    },
                },
                {
                    name: "givenName",
                    displayName: "Given name",
                    type: {
                        kind: "optional",
                        value: {
                            type: {
                                kind: "string",
                                value: {},
                            },
                        },
                    },
                },
                {
                    name: "familyName",
                    displayName: "Family name",
                    type: {
                        kind: "optional",
                        value: {
                            type: {
                                kind: "string",
                                value: {},
                            },
                        },
                    },
                },
                {
                    name: "email",
                    displayName: "Email",
                    type: {
                        kind: "optional",
                        value: {
                            type: {
                                kind: "string",
                                value: {},
                            },
                        },
                    },
                },
                {
                    name: "avatar",
                    displayName: "Avatar",
                    type: {
                        kind: "optional",
                        value: {
                            type: {
                                kind: "attachment",
                                value: {
                                    checks: [
                                        {
                                            test: {
                                                kind: "in",
                                                value: {
                                                    left: {
                                                        kind: "metadata",
                                                        value: {
                                                            field: "type",
                                                            expression: {
                                                                kind: "inputReference",
                                                                value: { name: "value" },
                                                            },
                                                        },
                                                    },
                                                    right: {
                                                        kind: "literal",
                                                        value: {
                                                            value: [
                                                                "image/png",
                                                                "image/jpeg",
                                                                "image/gif",
                                                                "image/svg+xml",
                                                            ],
                                                        },
                                                    },
                                                },
                                            },
                                        },
                                    ],
                                },
                            },
                        },
                    },
                },
            ],
        },
    ],
    linkTypes: [
        {
            id: "ri.ontology.main.relation.0a932a4d-9f7d-4874-980c-ef326adbc825",
            source: {
                objectType: "Issue",
                name: "issues",
                displayName: "Issue",
            },
            target: {
                objectType: "Project",
                name: "project",
                displayName: "Project",
            },
            foreignKey: "projectId",
            cardinality: "many",
        },
    ],
    actionTypes: [
        {
            name: "createIssue",
            displayName: "Create Issue",
            parameters: [
                {
                    name: "completedAt",
                    displayName: "Issue Completed At",
                    type: {
                        kind: "optional",
                        value: {
                            type: {
                                kind: "timestamp",
                                value: {},
                            },
                        },
                    },
                    description: "Completion timestamp when the issue is already completed.",
                },
                {
                    name: "attachments",
                    displayName: "Issue Attachments",
                    type: {
                        kind: "optional",
                        value: {
                            type: {
                                kind: "list",
                                value: {
                                    elementType: {
                                        kind: "attachment",
                                        value: {
                                            meta: {
                                                foundry: {
                                                    kind: "attachment",
                                                },
                                            },
                                            checks: [
                                                {
                                                    test: {
                                                        kind: "in",
                                                        value: {
                                                            left: {
                                                                kind: "metadata",
                                                                value: {
                                                                    field: "type",
                                                                    expression: {
                                                                        kind: "inputReference",
                                                                        value: { name: "value" },
                                                                    },
                                                                },
                                                            },
                                                            right: {
                                                                kind: "literal",
                                                                value: { value: ["image/png", "image/jpeg"] },
                                                            },
                                                        },
                                                    },
                                                },
                                            ],
                                        },
                                    },
                                },
                            },
                        },
                    },
                    description: "Optional files that support or explain the issue.",
                },
                {
                    name: "issueLabels",
                    displayName: "Issue Labels",
                    type: {
                        kind: "optional",
                        value: {
                            type: {
                                kind: "list",
                                value: {
                                    elementType: {
                                        kind: "string",
                                        value: {},
                                    },
                                },
                            },
                        },
                    },
                },
                {
                    name: "project",
                    displayName: "Project",
                    type: {
                        kind: "optional",
                        value: {
                            type: {
                                kind: "objectReference",
                                value: {
                                    objectType: "Project",
                                },
                            },
                        },
                    },
                    description: "Optional project used to group the issue.",
                },
                {
                    name: "description",
                    displayName: "Issue Description",
                    type: {
                        kind: "optional",
                        value: {
                            type: {
                                kind: "string",
                                value: {},
                            },
                        },
                    },
                    description: "Detailed context or requirements for the issue.",
                },
                {
                    name: "assignee",
                    displayName: "Assignee",
                    type: {
                        kind: "optional",
                        value: {
                            type: {
                                kind: "string",
                                value: {},
                            },
                        },
                    },
                },
                {
                    name: "title",
                    displayName: "Issue Title",
                    type: {
                        kind: "string",
                        value: {},
                    },
                    description: "Short summary of the issue.",
                },
                {
                    name: "status",
                    displayName: "Issue Status",
                    type: {
                        kind: "string",
                        value: {
                            checks: [
                                {
                                    test: {
                                        kind: "in",
                                        value: {
                                            left: { kind: "inputReference", value: { name: "value" } },
                                            right: {
                                                kind: "literal",
                                                value: {
                                                    value: ["Open", "In Progress", "Waiting", "Completed"],
                                                },
                                            },
                                        },
                                    },
                                },
                            ],
                            suggestions: [
                                {
                                    value: "Open",
                                    label: "Open",
                                },
                                {
                                    value: "In Progress",
                                    label: "In Progress",
                                },
                                {
                                    value: "Waiting",
                                    label: "Waiting",
                                },
                                {
                                    value: "Completed",
                                    label: "Completed",
                                },
                            ],
                        },
                    },
                    description: "Initial workflow state for the issue.",
                    defaultValue: {
                        kind: "literal",
                        value: {
                            value: "Open",
                        },
                    },
                },
                {
                    name: "__uuid_0df17cad-fc40-4f4b-b755-dfccb968d615",
                    displayName: "Generated UUID 1",
                    type: {
                        kind: "string",
                        value: {},
                    },
                    defaultValue: {
                        kind: "uuid",
                        value: {},
                    },
                },
                {
                    name: "__now",
                    displayName: "Current time",
                    type: {
                        kind: "timestamp",
                        value: {},
                    },
                    defaultValue: {
                        kind: "now",
                        value: {},
                    },
                },
            ],
            program: {
                kind: "atomic",
                edits: [
                    {
                        kind: "createObject",
                        value: {
                            objectType: "Issue",
                            values: [
                                {
                                    property: ["issueCompletedAt"],
                                    value: {
                                        kind: "inputReference",
                                        value: {
                                            name: "completedAt",
                                        },
                                    },
                                },
                                {
                                    property: ["issueStatus"],
                                    value: {
                                        kind: "inputReference",
                                        value: {
                                            name: "status",
                                        },
                                    },
                                },
                                {
                                    property: ["issueUpdatedAt"],
                                    value: {
                                        kind: "inputReference",
                                        value: {
                                            name: "__now",
                                        },
                                    },
                                },
                                {
                                    property: ["issueId"],
                                    value: {
                                        kind: "inputReference",
                                        value: {
                                            name: "__uuid_0df17cad-fc40-4f4b-b755-dfccb968d615",
                                        },
                                    },
                                },
                                {
                                    property: ["createdBy"],
                                    value: {
                                        kind: "user",
                                        value: {},
                                    },
                                },
                                {
                                    property: ["issueLabels"],
                                    value: {
                                        kind: "inputReference",
                                        value: {
                                            name: "issueLabels",
                                        },
                                    },
                                },
                                {
                                    property: ["issueTitle"],
                                    value: {
                                        kind: "inputReference",
                                        value: {
                                            name: "title",
                                        },
                                    },
                                },
                                {
                                    property: ["assignee"],
                                    value: {
                                        kind: "inputReference",
                                        value: {
                                            name: "assignee",
                                        },
                                    },
                                },
                                {
                                    property: ["issueAttachments"],
                                    value: {
                                        kind: "inputReference",
                                        value: {
                                            name: "attachments",
                                        },
                                    },
                                },
                                {
                                    property: ["projectId"],
                                    value: {
                                        kind: "getAt",
                                        value: {
                                            source: {
                                                kind: "lookup",
                                                value: {
                                                    reference: {
                                                        kind: "inputReference",
                                                        value: {
                                                            name: "project",
                                                        },
                                                    },
                                                },
                                            },
                                            path: ["projectId"],
                                        },
                                    },
                                },
                                {
                                    property: ["issueCreatedAt"],
                                    value: {
                                        kind: "inputReference",
                                        value: {
                                            name: "__now",
                                        },
                                    },
                                },
                                {
                                    property: ["issueDescription"],
                                    value: {
                                        kind: "inputReference",
                                        value: {
                                            name: "description",
                                        },
                                    },
                                },
                            ],
                        },
                    },
                ],
            },
            description:
                "Creates an issue with a generated identifier and system-managed creation and update timestamps.",
        },
        {
            name: "createProject",
            displayName: "Create Project",
            parameters: [
                {
                    name: "color",
                    displayName: "Project Color",
                    type: {
                        kind: "optional",
                        value: {
                            type: {
                                kind: "string",
                                value: {
                                    checks: [
                                        {
                                            test: {
                                                kind: "matches",
                                                value: {
                                                    left: {
                                                        kind: "inputReference",
                                                        value: { name: "value" },
                                                    },
                                                    right: {
                                                        kind: "literal",
                                                        value: {
                                                            value: "^#(?:[0-9A-Fa-f]{3}|[0-9A-Fa-f]{6})$",
                                                        },
                                                    },
                                                },
                                            },
                                        },
                                    ],
                                },
                            },
                        },
                    },
                    description: "Optional hexadecimal display color, such as #2D72D2.",
                },
                {
                    name: "description",
                    displayName: "Project Description",
                    type: {
                        kind: "optional",
                        value: {
                            type: {
                                kind: "string",
                                value: {},
                            },
                        },
                    },
                    description: "Summary of the project's purpose and scope.",
                },
                {
                    name: "title",
                    displayName: "Project Title",
                    type: {
                        kind: "string",
                        value: {},
                    },
                    description: "Human-readable project name.",
                },
                {
                    name: "__uuid_7af1b7e1-9b8f-470d-bcf1-e02376d353c1",
                    displayName: "Generated UUID 1",
                    type: {
                        kind: "string",
                        value: {},
                    },
                    defaultValue: {
                        kind: "uuid",
                        value: {},
                    },
                },
                {
                    name: "__now",
                    displayName: "Current time",
                    type: {
                        kind: "timestamp",
                        value: {},
                    },
                    defaultValue: {
                        kind: "now",
                        value: {},
                    },
                },
            ],
            program: {
                kind: "atomic",
                edits: [
                    {
                        kind: "createObject",
                        value: {
                            objectType: "Project",
                            values: [
                                {
                                    property: ["projectUpdatedAt"],
                                    value: {
                                        kind: "inputReference",
                                        value: {
                                            name: "__now",
                                        },
                                    },
                                },
                                {
                                    property: ["projectDescription"],
                                    value: {
                                        kind: "inputReference",
                                        value: {
                                            name: "description",
                                        },
                                    },
                                },
                                {
                                    property: ["projectColor"],
                                    value: {
                                        kind: "inputReference",
                                        value: {
                                            name: "color",
                                        },
                                    },
                                },
                                {
                                    property: ["projectId"],
                                    value: {
                                        kind: "inputReference",
                                        value: {
                                            name: "__uuid_7af1b7e1-9b8f-470d-bcf1-e02376d353c1",
                                        },
                                    },
                                },
                                {
                                    property: ["projectCreatedAt"],
                                    value: {
                                        kind: "inputReference",
                                        value: {
                                            name: "__now",
                                        },
                                    },
                                },
                                {
                                    property: ["projectTitle"],
                                    value: {
                                        kind: "inputReference",
                                        value: {
                                            name: "title",
                                        },
                                    },
                                },
                            ],
                        },
                    },
                ],
            },
            description:
                "Creates a project with a generated identifier and system-managed creation and update timestamps.",
        },
        {
            name: "deleteIssue",
            displayName: "Delete Issue",
            parameters: [
                {
                    name: "issue",
                    displayName: "Issue",
                    type: {
                        kind: "objectReference",
                        value: {
                            objectType: "Issue",
                        },
                    },
                    description: "Issue to permanently delete.",
                },
            ],
            program: {
                kind: "atomic",
                edits: [
                    {
                        kind: "deleteObject",
                        value: {
                            object: {
                                name: "issue",
                            },
                        },
                    },
                ],
            },
            description: "Permanently deletes a selected issue.",
        },
        {
            name: "deleteProject",
            displayName: "Delete Project",
            parameters: [
                {
                    name: "project",
                    displayName: "Project",
                    type: {
                        kind: "objectReference",
                        value: {
                            objectType: "Project",
                        },
                    },
                    description: "Project to permanently delete.",
                },
            ],
            program: {
                kind: "atomic",
                edits: [
                    {
                        kind: "deleteObject",
                        value: {
                            object: {
                                name: "project",
                            },
                        },
                    },
                ],
            },
            description: "Permanently deletes a selected project. Existing issues are not deleted.",
        },
        {
            name: "updateIssue",
            displayName: "Update Issue",
            parameters: [
                {
                    name: "completedAt",
                    displayName: "Issue Completed At",
                    type: {
                        kind: "optional",
                        value: {
                            type: {
                                kind: "timestamp",
                                value: {},
                            },
                        },
                    },
                    description: "Completion timestamp; clear this value when the issue is not completed.",
                    defaultValue: {
                        kind: "getAt",
                        value: {
                            source: {
                                kind: "lookup",
                                value: {
                                    reference: {
                                        kind: "inputReference",
                                        value: {
                                            name: "issue",
                                        },
                                    },
                                },
                            },
                            path: ["issueCompletedAt"],
                        },
                    },
                },
                {
                    name: "attachments",
                    displayName: "Issue Attachments",
                    type: {
                        kind: "optional",
                        value: {
                            type: {
                                kind: "list",
                                value: {
                                    elementType: {
                                        kind: "attachment",
                                        value: {
                                            meta: {
                                                foundry: {
                                                    kind: "attachment",
                                                },
                                            },
                                            checks: [
                                                {
                                                    test: {
                                                        kind: "in",
                                                        value: {
                                                            left: {
                                                                kind: "metadata",
                                                                value: {
                                                                    field: "type",
                                                                    expression: {
                                                                        kind: "inputReference",
                                                                        value: { name: "value" },
                                                                    },
                                                                },
                                                            },
                                                            right: {
                                                                kind: "literal",
                                                                value: { value: ["image/png", "image/jpeg"] },
                                                            },
                                                        },
                                                    },
                                                },
                                            ],
                                        },
                                    },
                                },
                            },
                        },
                    },
                    description: "Files that support or explain the issue.",
                    defaultValue: {
                        kind: "getAt",
                        value: {
                            source: {
                                kind: "lookup",
                                value: {
                                    reference: {
                                        kind: "inputReference",
                                        value: {
                                            name: "issue",
                                        },
                                    },
                                },
                            },
                            path: ["issueAttachments"],
                        },
                    },
                },
                {
                    name: "issue",
                    displayName: "Issue",
                    type: {
                        kind: "objectReference",
                        value: {
                            objectType: "Issue",
                        },
                    },
                    description: "Issue to update.",
                },
                {
                    name: "issueLabels",
                    displayName: "Issue Labels",
                    type: {
                        kind: "optional",
                        value: {
                            type: {
                                kind: "list",
                                value: {
                                    elementType: {
                                        kind: "string",
                                        value: {},
                                    },
                                },
                            },
                        },
                    },
                    defaultValue: {
                        kind: "getAt",
                        value: {
                            source: {
                                kind: "lookup",
                                value: {
                                    reference: {
                                        kind: "inputReference",
                                        value: {
                                            name: "issue",
                                        },
                                    },
                                },
                            },
                            path: ["issueLabels"],
                        },
                    },
                },
                {
                    name: "description",
                    displayName: "Issue Description",
                    type: {
                        kind: "optional",
                        value: {
                            type: {
                                kind: "string",
                                value: {},
                            },
                        },
                    },
                    description: "Detailed context or requirements for the issue.",
                    defaultValue: {
                        kind: "getAt",
                        value: {
                            source: {
                                kind: "lookup",
                                value: {
                                    reference: {
                                        kind: "inputReference",
                                        value: {
                                            name: "issue",
                                        },
                                    },
                                },
                            },
                            path: ["issueDescription"],
                        },
                    },
                },
                {
                    name: "project",
                    displayName: "Project",
                    type: {
                        kind: "optional",
                        value: {
                            type: {
                                kind: "objectReference",
                                value: {
                                    objectType: "Project",
                                },
                            },
                        },
                    },
                    description: "Optional project used to group the issue.",
                    defaultValue: {
                        kind: "getAt",
                        value: {
                            source: {
                                kind: "lookup",
                                value: {
                                    reference: {
                                        kind: "inputReference",
                                        value: {
                                            name: "issue",
                                        },
                                    },
                                },
                            },
                            path: ["projectId"],
                        },
                    },
                },
                {
                    name: "assignee",
                    displayName: "Assignee",
                    type: {
                        kind: "optional",
                        value: {
                            type: {
                                kind: "string",
                                value: {},
                            },
                        },
                    },
                    defaultValue: {
                        kind: "getAt",
                        value: {
                            source: {
                                kind: "lookup",
                                value: {
                                    reference: {
                                        kind: "inputReference",
                                        value: {
                                            name: "issue",
                                        },
                                    },
                                },
                            },
                            path: ["assignee"],
                        },
                    },
                },
                {
                    name: "title",
                    displayName: "Issue Title",
                    type: {
                        kind: "string",
                        value: {},
                    },
                    description: "Short summary of the issue.",
                    defaultValue: {
                        kind: "getAt",
                        value: {
                            source: {
                                kind: "lookup",
                                value: {
                                    reference: {
                                        kind: "inputReference",
                                        value: {
                                            name: "issue",
                                        },
                                    },
                                },
                            },
                            path: ["issueTitle"],
                        },
                    },
                },
                {
                    name: "status",
                    displayName: "Issue Status",
                    type: {
                        kind: "string",
                        value: {
                            checks: [
                                {
                                    test: {
                                        kind: "in",
                                        value: {
                                            left: { kind: "inputReference", value: { name: "value" } },
                                            right: {
                                                kind: "literal",
                                                value: {
                                                    value: ["Open", "In Progress", "Waiting", "Completed"],
                                                },
                                            },
                                        },
                                    },
                                },
                            ],
                            suggestions: [
                                {
                                    value: "Open",
                                    label: "Open",
                                },
                                {
                                    value: "In Progress",
                                    label: "In Progress",
                                },
                                {
                                    value: "Waiting",
                                    label: "Waiting",
                                },
                                {
                                    value: "Completed",
                                    label: "Completed",
                                },
                            ],
                        },
                    },
                    description: "New workflow state for the issue.",
                    defaultValue: {
                        kind: "getAt",
                        value: {
                            source: {
                                kind: "lookup",
                                value: {
                                    reference: {
                                        kind: "inputReference",
                                        value: {
                                            name: "issue",
                                        },
                                    },
                                },
                            },
                            path: ["issueStatus"],
                        },
                    },
                },
                {
                    name: "__now",
                    displayName: "Current time",
                    type: {
                        kind: "timestamp",
                        value: {},
                    },
                    defaultValue: {
                        kind: "now",
                        value: {},
                    },
                },
            ],
            program: {
                kind: "atomic",
                edits: [
                    {
                        kind: "updateObject",
                        value: {
                            object: {
                                name: "issue",
                            },
                            values: [
                                {
                                    property: ["issueCompletedAt"],
                                    value: {
                                        kind: "inputReference",
                                        value: {
                                            name: "completedAt",
                                        },
                                    },
                                },
                                {
                                    property: ["issueStatus"],
                                    value: {
                                        kind: "inputReference",
                                        value: {
                                            name: "status",
                                        },
                                    },
                                },
                                {
                                    property: ["issueUpdatedAt"],
                                    value: {
                                        kind: "inputReference",
                                        value: {
                                            name: "__now",
                                        },
                                    },
                                },
                                {
                                    property: ["issueLabels"],
                                    value: {
                                        kind: "inputReference",
                                        value: {
                                            name: "issueLabels",
                                        },
                                    },
                                },
                                {
                                    property: ["issueTitle"],
                                    value: {
                                        kind: "inputReference",
                                        value: {
                                            name: "title",
                                        },
                                    },
                                },
                                {
                                    property: ["assignee"],
                                    value: {
                                        kind: "inputReference",
                                        value: {
                                            name: "assignee",
                                        },
                                    },
                                },
                                {
                                    property: ["issueAttachments"],
                                    value: {
                                        kind: "inputReference",
                                        value: {
                                            name: "attachments",
                                        },
                                    },
                                },
                                {
                                    property: ["projectId"],
                                    value: {
                                        kind: "getAt",
                                        value: {
                                            source: {
                                                kind: "lookup",
                                                value: {
                                                    reference: {
                                                        kind: "inputReference",
                                                        value: {
                                                            name: "project",
                                                        },
                                                    },
                                                },
                                            },
                                            path: ["projectId"],
                                        },
                                    },
                                },
                                {
                                    property: ["issueDescription"],
                                    value: {
                                        kind: "inputReference",
                                        value: {
                                            name: "description",
                                        },
                                    },
                                },
                            ],
                        },
                    },
                ],
            },
            description:
                "Updates an issue's details, workflow state, optional project, attachments, and completion timestamp while refreshing its update timestamp.",
        },
        {
            name: "updateProject",
            displayName: "Update Project",
            parameters: [
                {
                    name: "color",
                    displayName: "Project Color",
                    type: {
                        kind: "optional",
                        value: {
                            type: {
                                kind: "string",
                                value: {
                                    checks: [
                                        {
                                            test: {
                                                kind: "matches",
                                                value: {
                                                    left: {
                                                        kind: "inputReference",
                                                        value: { name: "value" },
                                                    },
                                                    right: {
                                                        kind: "literal",
                                                        value: {
                                                            value: "^#(?:[0-9A-Fa-f]{3}|[0-9A-Fa-f]{6})$",
                                                        },
                                                    },
                                                },
                                            },
                                        },
                                    ],
                                },
                            },
                        },
                    },
                    description: "Optional hexadecimal display color, such as #2D72D2.",
                    defaultValue: {
                        kind: "getAt",
                        value: {
                            source: {
                                kind: "lookup",
                                value: {
                                    reference: {
                                        kind: "inputReference",
                                        value: {
                                            name: "project",
                                        },
                                    },
                                },
                            },
                            path: ["projectColor"],
                        },
                    },
                },
                {
                    name: "project",
                    displayName: "Project",
                    type: {
                        kind: "objectReference",
                        value: {
                            objectType: "Project",
                        },
                    },
                    description: "Project to update.",
                },
                {
                    name: "description",
                    displayName: "Project Description",
                    type: {
                        kind: "optional",
                        value: {
                            type: {
                                kind: "string",
                                value: {},
                            },
                        },
                    },
                    description: "Summary of the project's purpose and scope.",
                    defaultValue: {
                        kind: "getAt",
                        value: {
                            source: {
                                kind: "lookup",
                                value: {
                                    reference: {
                                        kind: "inputReference",
                                        value: {
                                            name: "project",
                                        },
                                    },
                                },
                            },
                            path: ["projectDescription"],
                        },
                    },
                },
                {
                    name: "title",
                    displayName: "Project Title",
                    type: {
                        kind: "string",
                        value: {},
                    },
                    description: "Human-readable project name.",
                    defaultValue: {
                        kind: "getAt",
                        value: {
                            source: {
                                kind: "lookup",
                                value: {
                                    reference: {
                                        kind: "inputReference",
                                        value: {
                                            name: "project",
                                        },
                                    },
                                },
                            },
                            path: ["projectTitle"],
                        },
                    },
                },
                {
                    name: "__now",
                    displayName: "Current time",
                    type: {
                        kind: "timestamp",
                        value: {},
                    },
                    defaultValue: {
                        kind: "now",
                        value: {},
                    },
                },
            ],
            program: {
                kind: "atomic",
                edits: [
                    {
                        kind: "updateObject",
                        value: {
                            object: {
                                name: "project",
                            },
                            values: [
                                {
                                    property: ["projectUpdatedAt"],
                                    value: {
                                        kind: "inputReference",
                                        value: {
                                            name: "__now",
                                        },
                                    },
                                },
                                {
                                    property: ["projectDescription"],
                                    value: {
                                        kind: "inputReference",
                                        value: {
                                            name: "description",
                                        },
                                    },
                                },
                                {
                                    property: ["projectColor"],
                                    value: {
                                        kind: "inputReference",
                                        value: {
                                            name: "color",
                                        },
                                    },
                                },
                                {
                                    property: ["projectTitle"],
                                    value: {
                                        kind: "inputReference",
                                        value: {
                                            name: "title",
                                        },
                                    },
                                },
                            ],
                        },
                    },
                ],
            },
            description:
                "Updates a project's title, description, and display color while refreshing its update timestamp.",
        },
    ],
    functions: [],
    user: { kind: "objectReference", value: { objectType: "User" } },
};
export default ontology as TypedOntology<Definition>;
