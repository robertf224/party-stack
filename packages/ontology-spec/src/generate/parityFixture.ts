import * as s from "../author.js";
import { cast, now } from "../expression.js";
import { updateObject, deleteObject } from "../program.js";
const address = s.namedType("Address", s.struct({ city: s.string(), extra: s.optional(s.string()) }));
const image = s.image(["image/png", "image/jpeg"]);
export const board = s.ontology({
    types: [address],
    objectTypes: {
        User: s.objectType({
            primaryKey: "id",
            properties: { id: s.string(), address: s.reference(address) },
        }),
        Task: s.objectType({
            primaryKey: "id",
            properties: {
                id: s.integer(),
                owner: s.objectReference("User"),
                priority: s.integer(),
                status: s.enumOf(["open", "done"]),
                thumbnail: s.optional(image),
                tags: s.list(s.string()),
                address: s.reference(address),
            },
        }),
        Unlinked: s.objectType({ primaryKey: "key", properties: { key: s.integer() } }),
    },
    linkTypes: [
        {
            source: { objectType: "Task", name: "tasks", displayName: "Tasks" },
            target: { objectType: "User", name: "creator", displayName: "Creator" },
            foreignKey: "owner",
            cardinality: "many",
        },
    ],
    actionTypes: ({ objectReference, createObject }) => ({
        add: s.actionType({
            parameters: {
                id: s.integer(),
                owner: objectReference("User"),
                address: s.reference(address),
                tags: s.list(s.string()),
            },
            program: ({ id, owner, address, tags }) => [
                createObject("Task", { id, owner, address, tags, priority: 0, status: "open" }),
            ],
        }),
        edit: s.actionType({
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
    functions: { upload: s.functionSignature({ parameters: { files: s.list(image) }, returnType: image }) },
});
