/**
 * Example: Blog ontology with Authors, Posts, and Comments.
 *
 * Demonstrates:
 * - Object types with primary keys and typed properties
 * - Value types (reusable structured types)
 * - Link types with cardinality
 * - Attachment properties (e.g. author avatar)
 * - String enum constraints (e.g. post status)
 * - Optional properties and timestamps
 */

import { Type, StringConstraint, Expression, ObjectEdit } from "../ir/index.js";
import type { OntologyIR } from "../ir/index.js";

export default {
    types: [
        {
            name: "Address",
            description: "A mailing address.",
            type: Type.struct({
                fields: [
                    { name: "line1", displayName: "Line 1", type: Type.string({}) },
                    {
                        name: "line2",
                        displayName: "Line 2",
                        type: Type.optional({ type: Type.string({}) }),
                    },
                    { name: "city", displayName: "City", type: Type.string({}) },
                    { name: "state", displayName: "State", type: Type.string({}) },
                    { name: "zip", displayName: "ZIP", type: Type.string({}) },
                ],
            }),
        },
    ],

    objectTypes: [
        {
            name: "Author",
            displayName: "Author",
            pluralDisplayName: "Authors",
            description: "A blog author.",
            primaryKey: "authorId",
            properties: [
                {
                    name: "authorId",
                    displayName: "Author ID",
                    type: Type.string({}),
                },
                {
                    name: "name",
                    displayName: "Name",
                    type: Type.string({}),
                },
                {
                    name: "email",
                    displayName: "Email",
                    type: Type.string({}),
                },
                {
                    name: "bio",
                    displayName: "Bio",
                    type: Type.optional({ type: Type.string({}) }),
                },
                {
                    name: "avatar",
                    displayName: "Avatar",
                    description: "The author's profile picture.",
                    type: Type.optional({ type: Type.attachment({}) }),
                },
                {
                    name: "address",
                    displayName: "Address",
                    type: Type.optional({ type: Type.reference({ name: "Address" }) }),
                },
                {
                    name: "createdAt",
                    displayName: "Created At",
                    type: Type.timestamp({}),
                },
            ],
        },
        {
            name: "Post",
            displayName: "Blog Post",
            pluralDisplayName: "Posts",
            description: "A blog post.",
            primaryKey: "postId",
            properties: [
                {
                    name: "postId",
                    displayName: "Post ID",
                    type: Type.string({}),
                },
                {
                    name: "title",
                    displayName: "Title",
                    type: Type.string({}),
                },
                {
                    name: "body",
                    displayName: "Body",
                    type: Type.string({}),
                },
                {
                    name: "authorId",
                    displayName: "Author ID",
                    type: Type.string({}),
                },
                {
                    name: "status",
                    displayName: "Status",
                    type: Type.string({
                        constraint: StringConstraint.enum({
                            options: [
                                { value: "draft", label: "Draft" },
                                { value: "published", label: "Published" },
                                { value: "archived", label: "Archived" },
                            ],
                        }),
                    }),
                },
                {
                    name: "coverImage",
                    displayName: "Cover Image",
                    type: Type.optional({ type: Type.attachment({}) }),
                },
                {
                    name: "tags",
                    displayName: "Tags",
                    type: Type.list({ elementType: Type.string({}) }),
                },
                {
                    name: "createdAt",
                    displayName: "Created At",
                    type: Type.timestamp({}),
                },
                {
                    name: "publishedAt",
                    displayName: "Published At",
                    type: Type.optional({ type: Type.timestamp({}) }),
                },
            ],
        },
        {
            name: "Comment",
            displayName: "Comment",
            pluralDisplayName: "Comments",
            description: "A comment on a blog post.",
            primaryKey: "commentId",
            properties: [
                {
                    name: "commentId",
                    displayName: "Comment ID",
                    type: Type.string({}),
                },
                {
                    name: "body",
                    displayName: "Body",
                    type: Type.string({}),
                },
                {
                    name: "postId",
                    displayName: "Post ID",
                    type: Type.string({}),
                },
                {
                    name: "authorId",
                    displayName: "Author ID",
                    type: Type.string({}),
                },
                {
                    name: "createdAt",
                    displayName: "Created At",
                    type: Type.timestamp({}),
                },
            ],
        },
    ],

    linkTypes: [
        {
            id: "Post:author",
            source: {
                objectType: "Post",
                name: "posts",
                displayName: "Posts",
            },
            target: {
                objectType: "Author",
                name: "author",
                displayName: "Author",
            },
            foreignKey: "authorId",
            cardinality: "many",
        },
        {
            id: "Comment:post",
            source: {
                objectType: "Comment",
                name: "comments",
                displayName: "Comments",
            },
            target: {
                objectType: "Post",
                name: "post",
                displayName: "Post",
            },
            foreignKey: "postId",
            cardinality: "many",
        },
        {
            id: "Comment:author",
            source: {
                objectType: "Comment",
                name: "comment",
                displayName: "Comment",
            },
            target: {
                objectType: "Author",
                name: "author",
                displayName: "Author",
            },
            foreignKey: "authorId",
            cardinality: "one",
        },
    ],
    actionTypes: [
        {
            name: "createPost",
            displayName: "Create Post",
            description: "Create a new blog post.",
            parameters: [
                {
                    name: "postId",
                    displayName: "Post ID",
                    type: Type.string({}),
                    defaultValue: Expression.uuid({}),
                },
                {
                    name: "author",
                    displayName: "Author",
                    type: Type.objectReference({ objectType: "Author" }),
                },
                {
                    name: "title",
                    displayName: "Title",
                    type: Type.string({}),
                },
                {
                    name: "body",
                    displayName: "Body",
                    type: Type.string({}),
                },
                {
                    name: "status",
                    displayName: "Status",
                    type: Type.string({
                        constraint: StringConstraint.enum({
                            options: [
                                { value: "draft", label: "Draft" },
                                { value: "published", label: "Published" },
                                { value: "archived", label: "Archived" },
                            ],
                        }),
                    }),
                },
                {
                    name: "tags",
                    displayName: "Tags",
                    type: Type.list({ elementType: Type.string({}) }),
                },
                {
                    name: "createdAt",
                    displayName: "Created At",
                    type: Type.timestamp({}),
                    defaultValue: Expression.now({}),
                },
            ],
            program: {
                kind: "atomic",
                edits: [
                    ObjectEdit.createObject({
                        objectType: "Post",
                        values: [
                            {
                                property: ["postId"],
                                value: Expression.inputReference({ name: "postId" }),
                            },
                            {
                                property: ["title"],
                                value: Expression.inputReference({ name: "title" }),
                            },
                            {
                                property: ["body"],
                                value: Expression.inputReference({ name: "body" }),
                            },
                            {
                                property: ["authorId"],
                                value: Expression.getAt({
                                    source: Expression.lookup({
                                        reference: Expression.inputReference({
                                            name: "author",
                                        }),
                                    }),
                                    path: ["authorId"],
                                }),
                            },
                            {
                                property: ["status"],
                                value: Expression.inputReference({ name: "status" }),
                            },
                            {
                                property: ["tags"],
                                value: Expression.inputReference({ name: "tags" }),
                            },
                            {
                                property: ["createdAt"],
                                value: Expression.inputReference({ name: "createdAt" }),
                            },
                        ],
                    }),
                ],
            },
        },
    ],
    functions: [
        {
            name: "searchPosts",
            displayName: "Search Posts",
            description: "Search blog posts by query text.",
            parameters: [
                {
                    name: "query",
                    displayName: "Query",
                    type: Type.string({}),
                },
                {
                    name: "limit",
                    displayName: "Limit",
                    type: Type.optional({ type: Type.integer({}) }),
                },
            ],
            returnType: Type.list({ elementType: Type.objectReference({ objectType: "Post" }) }),
        },
    ],
} satisfies OntologyIR;
