import * as s from "../author.js";
import { cast, now } from "../expression.js";
import { patternCheck } from "../ir/choices.js";
import { updateObject, deleteObject } from "../program.js";
import { eq, field, literal, selectCase, selectField, sub, user } from "../query/ir.js";
// A generated definition carries the target ID without embedding the target's model.
const editor = {
    id: "editor" as const,
    types: [],
    objectTypes: [],
    linkTypes: [],
    actionTypes: [],
    functions: [],
};
const address = s.struct({ city: s.string(), extra: s.optional(s.string()) });
const image = s.image(["image/png", "image/jpeg"]);
export const board = s.ontology({
    id: "example.board",
    types: {
        Address: address,
        UserId: s.namedType(s.string({ checks: [patternCheck("^user-[0-9]+$")] }), {
            id: "provider-key",
            nominal: true,
        }),
    },
    objectTypes: ({ reference }) => ({
        User: s.objectType({
            primaryKey: "id",
            properties: { id: reference("UserId"), address: reference("Address") },
        }),
        Task: s.objectType({
            primaryKey: "id",
            properties: {
                id: s.integer(),
                owner: s.objectReference("User", reference("UserId")),
                priority: s.integer(),
                status: s.oneOf(["open", "done"]),
                thumbnail: s.optional(image),
                editor: s.optional(s.ontologyReference(editor)),
                directory: s.optional(s.egressReference("directory")),
                tags: s.list(s.string()),
                address: reference("Address"),
            },
        }),
        Unlinked: s.objectType({ primaryKey: "key", properties: { key: s.integer() } }),
    }),
    linkTypes: [
        {
            source: { objectType: "Task", name: "tasks", displayName: "Tasks" },
            target: { objectType: "User", name: "creator", displayName: "Creator" },
            foreignKey: "owner",
            cardinality: "many",
        },
    ],
    actionTypes: ({ reference, objectReference, createObject }) => ({
        add: s.actionType({
            parameters: {
                id: s.integer(),
                owner: objectReference("User"),
                address: reference("Address"),
                tags: s.list(s.string()),
            },
            program: ({ id, owner, address, tags }) => [
                createObject("Task", { id, owner, address, tags, priority: 0, status: "open" }),
            ],
        }),
        edit: s.actionType({
            checks: [
                { test: literal(true), code: "AlreadyClosed" },
                { test: literal(true), code: "MissingTask" },
            ],
            parameters: {
                task: objectReference("Task"),
                text: s.string(),
                at: { type: s.timestamp(), defaultValue: now() },
                note: s.optional(s.string()),
            },
            program: ({ task, text }) => [updateObject(task, { priority: cast(text, "integer") })],
        }),
        remove: s.actionType({
            parameters: { task: objectReference("Task") },
            program: ({ task }) => [deleteObject(task)],
        }),
    }),
    functions: {
        updates: s.functionSignature({
            parameters: { id: s.integer() },
            returnType: s.stream(s.struct({ text: s.string() })),
        }),
        upload: s.functionSignature({ parameters: { files: s.list(image) }, returnType: image }),
    },
});

const issue = {
    Issue: s.objectType({
        primaryKey: "id",
        properties: {
            id: s.integer(),
            title: s.string(),
            note: s.optional(s.string()),
            owner: s.string(),
            secret: s.string(),
        },
    }),
};
const title = selectField("title", field("item", "title"));
const note = selectField("note", field("item", "note"));
const from = { source: { objectType: "Issue" as const }, binding: "item" as const };
export const issues = s.ontology({
    id: "example.issues",
    user: s.string(),
    objectTypes: issue,
    actionTypes: { inspect: s.actionType({ parameters: {} }) },
    policy: {
        objects: {
            select: [
                sub("mine", {
                    from,
                    where: eq(field("item", "owner"), user()),
                    select: [
                        selectField("owner", field("item", "owner")),
                        selectCase({
                            branches: [
                                {
                                    condition: eq(user(), literal("admin")),
                                    select: [title, note, selectField("secret", field("item", "secret"))],
                                },
                            ],
                            else: [title, note],
                        }),
                    ],
                }),
            ],
        },
        actions: [
            {
                actionType: "inspect",
                check: literal(true),
                additionalObjects: { select: [sub("others", { from, select: [title, note] })] },
            },
        ],
    },
});
