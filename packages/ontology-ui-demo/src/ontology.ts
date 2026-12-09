/**
 * A made-up project tracker: projects, issues, people, labels and comments, plus the app's local
 * ontology of favorites. Timestamps are ISO strings, and actions take the time as a parameter, so
 * the scenario's clock decides it (see the README's shortcuts).
 */
import { o } from "@party-stack/ontology-spec";
import type { ActionTypeDef, Expression, OntologyIR, PropertyDef, TypeDef } from "@party-stack/ontology-spec";

const prop = (name: string, type: TypeDef = o.string({}), optional = true): PropertyDef => ({
    name,
    displayName: name,
    type: optional ? o.optional({ type }) : type,
});
const key = (name: string): PropertyDef => prop(name, o.string({}), false);
const input = (name: string): Expression => o.Expression.inputReference({ name });
const set = (property: string, value: Expression) => ({ property: [property], value });
const param = (name: string, type: TypeDef = o.string({}), optional = false) => ({
    name,
    displayName: name,
    type: optional ? o.optional({ type }) : type,
});

export const statuses = ["backlog", "todo", "in_progress", "in_review", "done", "canceled"] as const;
export type IssueStatus = (typeof statuses)[number];

const actions: ActionTypeDef[] = [
    {
        name: "createIssue",
        displayName: "Create issue",
        parameters: [
            param("title"),
            param("description", o.string({}), true),
            param("projectId"),
            param("assigneeId", o.string({}), true),
            param("labelId", o.string({}), true),
            param("priority", o.integer({}), true),
            param("at"),
        ],
        logic: [
            {
                kind: "createObject",
                value: {
                    objectType: "Issue",
                    values: [
                        set("issueId", o.Expression.uuid({})),
                        set("title", input("title")),
                        set("description", input("description")),
                        set("projectId", input("projectId")),
                        set("assigneeId", input("assigneeId")),
                        set("labelId", input("labelId")),
                        set("priority", input("priority")),
                        set("status", o.Expression.literal({ value: "todo" })),
                        set("createdAt", input("at")),
                        set("updatedAt", input("at")),
                    ],
                },
            },
        ],
    },
    {
        name: "setIssueStatus",
        displayName: "Set status",
        parameters: [
            param("issue", o.objectReference({ objectType: "Issue" })),
            param("status"),
            param("at"),
        ],
        logic: [
            {
                kind: "updateObject",
                value: {
                    object: { name: "issue" },
                    values: [set("status", input("status")), set("updatedAt", input("at"))],
                },
            },
        ],
    },
    {
        name: "assignIssue",
        displayName: "Assign",
        parameters: [
            param("issue", o.objectReference({ objectType: "Issue" })),
            param("assigneeId", o.string({}), true),
            param("at"),
        ],
        logic: [
            {
                kind: "updateObject",
                value: {
                    object: { name: "issue" },
                    values: [set("assigneeId", input("assigneeId")), set("updatedAt", input("at"))],
                },
            },
        ],
    },
    {
        name: "addComment",
        displayName: "Comment",
        parameters: [param("issueId"), param("authorId"), param("body"), param("at")],
        logic: [
            {
                kind: "createObject",
                value: {
                    objectType: "Comment",
                    values: [
                        set("commentId", o.Expression.uuid({})),
                        set("issueId", input("issueId")),
                        set("authorId", input("authorId")),
                        set("body", input("body")),
                        set("createdAt", input("at")),
                    ],
                },
            },
        ],
    },
];

const link = (
    source: string,
    sourceName: string,
    target: string,
    targetName: string,
    foreignKey: string
) => ({
    source: { objectType: source, name: sourceName, displayName: sourceName },
    target: { objectType: target, name: targetName, displayName: targetName },
    foreignKey,
    cardinality: "many" as const,
});

export const trackerIr: OntologyIR = {
    types: [],
    objectTypes: [
        {
            name: "Project",
            displayName: "Project",
            pluralDisplayName: "Projects",
            primaryKey: "projectId",
            title: "name",
            properties: [
                key("projectId"),
                prop("key"),
                prop("name"),
                prop("color"),
                prop("leadId"),
                prop("state"),
                prop("summary"),
            ],
        },
        {
            name: "Person",
            displayName: "Person",
            pluralDisplayName: "People",
            primaryKey: "personId",
            title: "name",
            properties: [key("personId"), prop("name"), prop("email"), prop("team"), prop("role")],
        },
        {
            name: "Label",
            displayName: "Label",
            pluralDisplayName: "Labels",
            primaryKey: "labelId",
            title: "name",
            properties: [key("labelId"), prop("name"), prop("tone")],
        },
        {
            name: "Issue",
            displayName: "Issue",
            pluralDisplayName: "Issues",
            primaryKey: "issueId",
            title: "title",
            properties: [
                key("issueId"),
                prop("key"),
                prop("title"),
                prop("description"),
                prop("status"),
                prop("priority", o.integer({})),
                prop("projectId"),
                prop("assigneeId"),
                prop("labelId"),
                prop("estimate", o.integer({})),
                prop("createdAt"),
                prop("updatedAt"),
            ],
        },
        {
            name: "Comment",
            displayName: "Comment",
            pluralDisplayName: "Comments",
            primaryKey: "commentId",
            properties: [
                key("commentId"),
                prop("issueId"),
                prop("authorId"),
                prop("body"),
                prop("createdAt"),
            ],
        },
    ],
    linkTypes: [
        link("Issue", "issues", "Project", "project", "projectId"),
        link("Issue", "assignedIssues", "Person", "assignee", "assigneeId"),
        link("Issue", "issues", "Label", "label", "labelId"),
        link("Comment", "comments", "Issue", "issue", "issueId"),
        link("Comment", "comments", "Person", "author", "authorId"),
        link("Project", "ledProjects", "Person", "lead", "leadId"),
    ],
    actionTypes: actions,
    functions: [],
};

/** Durable local state: what this device remembers, read and written like any ontology. */
export const localIr: OntologyIR = {
    types: [],
    objectTypes: [
        {
            name: "Favorite",
            displayName: "Favorite",
            pluralDisplayName: "Favorites",
            primaryKey: "issueId",
            properties: [key("issueId"), prop("title"), prop("key"), prop("createdAt")],
        },
    ],
    linkTypes: [],
    actionTypes: [
        {
            name: "addFavorite",
            displayName: "Favorite",
            parameters: [
                param("issueId"),
                param("title", o.string({}), true),
                param("key", o.string({}), true),
                param("at"),
            ],
            logic: [
                {
                    kind: "createObject",
                    value: {
                        objectType: "Favorite",
                        values: [
                            set("issueId", input("issueId")),
                            set("title", input("title")),
                            set("key", input("key")),
                            set("createdAt", input("at")),
                        ],
                    },
                },
            ],
        },
        {
            name: "removeFavorite",
            displayName: "Unfavorite",
            parameters: [param("favorite", o.objectReference({ objectType: "Favorite" }))],
            logic: [{ kind: "deleteObject", value: { object: { name: "favorite" } } }],
        },
    ],
    functions: [],
};

type Optional<T> = { [K in keyof T]?: T[K] };
export type Project = Optional<{
    key: string;
    name: string;
    color: string;
    leadId: string;
    state: string;
    summary: string;
}> & {
    projectId: string;
};
export type Person = Optional<{ name: string; email: string; team: string; role: string }> & {
    personId: string;
};
export type Label = Optional<{ name: string; tone: string }> & {
    labelId: string;
};
export type Issue = Optional<{
    key: string;
    title: string;
    description: string;
    status: IssueStatus;
    /** 1 urgent, 2 high, 3 medium, 4 low. */
    priority: number;
    projectId: string;
    assigneeId: string;
    labelId: string;
    estimate: number;
    createdAt: string;
    updatedAt: string;
}> & {
    issueId: string;
};
export type Comment = Optional<{
    issueId: string;
    authorId: string;
    body: string;
    createdAt: string;
}> & {
    commentId: string;
};
export type Favorite = Optional<{ title: string; key: string; createdAt: string }> & {
    issueId: string;
};

/** The tracker's TypeScript definition, as party-stack's codegen would write it. */
export type TrackerOntology = {
    objectTypes: { Project: Project; Person: Person; Label: Label; Issue: Issue; Comment: Comment };
    links: {
        Issue: {
            project: { objectType: "Project"; cardinality: "one" };
            assignee: { objectType: "Person"; cardinality: "one" };
            label: { objectType: "Label"; cardinality: "one" };
            comments: { objectType: "Comment"; cardinality: "many" };
        };
        Project: {
            issues: { objectType: "Issue"; cardinality: "many" };
            lead: { objectType: "Person"; cardinality: "one" };
        };
        Person: {
            assignedIssues: { objectType: "Issue"; cardinality: "many" };
            comments: { objectType: "Comment"; cardinality: "many" };
            ledProjects: { objectType: "Project"; cardinality: "many" };
        };
        Label: { issues: { objectType: "Issue"; cardinality: "many" } };
        Comment: {
            issue: { objectType: "Issue"; cardinality: "one" };
            author: { objectType: "Person"; cardinality: "one" };
        };
    };
    actionTypes: {
        createIssue: {
            parameters: {
                title: string;
                description?: string;
                projectId: string;
                assigneeId?: string;
                labelId?: string;
                priority?: number;
                at: string;
            };
            returnType: void;
        };
        setIssueStatus: { parameters: { issue: string; status: string; at: string }; returnType: void };
        assignIssue: { parameters: { issue: string; assigneeId?: string; at: string }; returnType: void };
        addComment: {
            parameters: { issueId: string; authorId: string; body: string; at: string };
            returnType: void;
        };
    };
    functions: Record<never, never>;
};
export type LocalOntology = {
    objectTypes: { Favorite: Favorite };
    links: Record<never, never>;
    actionTypes: {
        addFavorite: {
            parameters: { issueId: string; title?: string; key?: string; at: string };
            returnType: void;
        };
        removeFavorite: { parameters: { favorite: string }; returnType: void };
    };
    functions: Record<never, never>;
};
