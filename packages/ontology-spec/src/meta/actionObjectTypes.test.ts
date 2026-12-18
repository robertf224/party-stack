import { expect, it } from "vitest";
import { o } from "../ir/generated/builders.js";
import { and, compileQuery, contains, eq, length, queryBuilder } from "../query/index.js";
import { validateQueryDocument } from "../query/ir.js";
import { actionObjectTypes, metaOntology, type MetaOntology } from "./index.js";

it("finds references inside action inputs and assigns only each step's targets", () => {
    const task = o.objectReference({ objectType: "Task" });
    const facility = o.objectReference({ objectType: "Facility" });
    expect(
        actionObjectTypes({
            parameters: [
                {
                    name: "details",
                    displayName: "Details",
                    type: o.struct({
                        fields: [
                            {
                                name: "owner",
                                displayName: "Owner",
                                type: o.objectReference({ objectType: "Employee" }),
                            },
                            { name: "location", displayName: "Location", type: facility },
                        ],
                    }),
                },
                { name: "site", displayName: "Site", type: o.optional({ type: facility }) },
                { name: "tasks", displayName: "Tasks", type: o.list({ elementType: task }) },
            ],
            logic: [
                o.ActionLogicStep.createObject({ objectType: "Task", values: [] }),
                o.ActionLogicStep.createObject({ objectType: "Task", values: [] }),
                o.ActionLogicStep.updateObject({ object: { name: "site" }, values: [] }),
                o.ActionLogicStep.deleteObject({ object: { name: "tasks" } }),
                o.ActionLogicStep.deleteObject({ object: { name: "missing" } }),
            ],
        })
    ).toEqual({
        inputObjectTypes: ["Employee", "Facility", "Task"],
        createdObjectTypes: ["Task", "Task"],
        updatedObjectTypes: ["Facility"],
        deletedObjectTypes: ["Task"],
    });
});

it("can filter a typed metadata query by exactly one create step", () => {
    const query = queryBuilder<MetaOntology>()
        .from({ action: "ActionType" })
        .where(({ action }) =>
            and(contains(action.createdObjectTypes, "Task"), eq(length(action.createdObjectTypes), 1))
        )
        .select(({ action }) => ({ name: action.name }));
    expect(validateQueryDocument(metaOntology, compileQuery(query).document)).toEqual([]);
});
