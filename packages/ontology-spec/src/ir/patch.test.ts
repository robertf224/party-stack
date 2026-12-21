import { expect, it } from "vitest";
import { o } from "./generated/builders.js";
import { withDefinitionIds, withoutDefaultIds } from "./ids.js";
import { patchOntology } from "./patch.js";
import type { OntologyIR, ObjectTypeDef } from "./generated/types.js";

const id = { name: "id", displayName: "ID", type: o.string({}) };
const task: ObjectTypeDef = {
    id: "task-ID",
    name: "Task",
    displayName: "Task",
    pluralDisplayName: "Tasks",
    primaryKey: "id",
    properties: [id, { ...id, name: "parent", displayName: "Parent" }],
};
const note = { ...task, name: "Note", id: "note-ID" };
const link = (objectType: string) => ({
    source: { objectType, name: "children", displayName: "Children" },
    target: { objectType, name: "parentTask", displayName: "Parent" },
    foreignKey: "parent",
    cardinality: "many" as const,
});
const base: OntologyIR = {
    description: "Initial",
    displayName: "Work",
    types: [{ name: "Status", type: o.string({}) }],
    objectTypes: [task, note],
    linkTypes: [link("Task")],
    actionTypes: [{ name: "edit", displayName: "Edit", parameters: [id], logic: [] }],
    functions: [],
};

it("applies related edits by stable ID before validating references, preserving order and untouched rows", () => {
    const renamed = { ...task, name: "Job" };
    const update = [renamed];
    expect(() => patchOntology(base, { objectTypes: { update } })).toThrow(/linkTypes/);
    const next = patchOntology(base, {
        description: null,
        objectTypes: { update, create: [{ ...note, name: "Memo", id: "memo-ID" }] },
        linkTypes: { remove: ["Task.parentTask"], create: [link("Job")] },
    });
    expect(next.objectTypes.map((t) => t.name)).toEqual(["Job", "Note", "Memo"]);
    expect(next.linkTypes).toEqual([link("Job")]);
    expect(next.displayName).toBe("Work");
    expect(next).not.toHaveProperty("description");
    expect(next.actionTypes).toEqual(base.actionTypes);
    expect(base.description).toBe("Initial");
    // Neither the replacement nor the untouched rows share mutable state.
    next.objectTypes[0]!.properties[0]!.name = "changed";
    next.actionTypes[0]!.parameters.length = 0;
    expect(renamed.properties[0]!.name).toBe("id");
    expect(base.actionTypes[0]!.parameters).toHaveLength(1);
});

it("uses the IDs supplied by metadata, including defaults", () => {
    const before = withDefinitionIds(base);
    const result = patchOntology(before, {
        types: { remove: ["Status"] },
        actionTypes: { remove: ["edit"] },
        displayName: "Revised",
    });
    expect(withoutDefaultIds(result)).toEqual({
        ...base,
        types: [],
        actionTypes: [],
        displayName: "Revised",
    });
    expect(patchOntology(base, {})).toEqual(base);
});

it("rejects stale, conflicting and ambiguous edits", () => {
    expect(() => patchOntology(base, { objectTypes: { remove: ["Task"] } })).toThrow(/Unknown object type/);
    expect(() => patchOntology(base, { objectTypes: { update: [{ ...note, id: "old" }] } })).toThrow(
        /Unknown object type/
    );
    expect(() => patchOntology(base, { objectTypes: { create: [task] } })).toThrow(/Existing object type/);
    expect(() => patchOntology(base, { objectTypes: { update: [note], remove: ["note-ID"] } })).toThrow(
        /one edit/
    );
    expect(() => patchOntology(base, { objectTypes: { remove: ["note-ID"], create: [note] } })).toThrow(
        /one edit/
    );
    expect(() => patchOntology({ ...base, objectTypes: [task, task] }, {})).toThrow(
        /duplicate object type ID/
    );
    expect(() =>
        patchOntology(base, {
            objectTypes: { update: [{ ...task, properties: [id, { ...id, id: "id", name: "other" }] }] },
        })
    ).toThrow(/duplicate Task property ID/);
    expect(() =>
        patchOntology(base, {
            actionTypes: {
                update: [{ ...base.actionTypes[0]!, parameters: [id, { ...id, id: "id", name: "other" }] }],
            },
        })
    ).toThrow(/duplicate edit parameter ID/);
    expect(() => patchOntology(base, { objectTypes: { remove: ["task-ID"] } })).toThrow(/linkTypes/);
    expect(base.objectTypes).toEqual([task, note]);
});
