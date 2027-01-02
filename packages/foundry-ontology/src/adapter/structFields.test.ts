import { Type } from "@party-stack/ontology-spec";
import * as q from "@party-stack/ontology-spec/query/ir";
import { and, eq, field, gt } from "@party-stack/ontology-storage";
import { beforeEach, expect, test, vi } from "vite-plus/test";
import {
    loadSelectableStructFields,
    mentionedPaths,
    needsHints,
    structFields,
    target,
} from "./structFields.js";
import type { OntologyClient } from "@party-stack/foundry-client";
import type { ObjectTypeDef, OntologyIR } from "@party-stack/ontology-spec";

const mocks = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@osdk/foundry.ontologies", () => ({ ObjectTypesV2: { get: mocks.get } }));
beforeEach(() => mocks.get.mockReset());

const definition: ObjectTypeDef = {
    name: "Task",
    displayName: "Task",
    pluralDisplayName: "Tasks",
    primaryKey: "id",
    properties: [
        { name: "id", displayName: "ID", type: Type.string({}) },
        { name: "location", displayName: "Location", type: Type.optional({ type: Type.geopoint({}) }) },
        {
            name: "links",
            displayName: "Links",
            type: Type.list({
                elementType: Type.struct({
                    fields: [{ name: "target", displayName: "Target", type: Type.string({}) }],
                }),
            }),
        },
        {
            name: "details",
            displayName: "Details",
            type: Type.optional({
                type: Type.struct({
                    fields: [
                        {
                            name: "status",
                            displayName: "Status",
                            type: Type.optional({ type: Type.string({}) }),
                        },
                        {
                            name: "score",
                            displayName: "Score",
                            type: Type.optional({ type: Type.integer({}) }),
                        },
                        {
                            name: "seen",
                            displayName: "Seen",
                            type: Type.optional({ type: Type.timestamp({}) }),
                        },
                        {
                            name: "done",
                            displayName: "Done",
                            type: Type.optional({ type: Type.boolean({}) }),
                        },
                    ],
                }),
            }),
        },
    ],
};
const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    actionTypes: [],
    functions: [],
    objectTypes: [definition],
};

test("only fields of struct properties are struct fields, and a string is exact only when Selectable", () => {
    expect(Object.fromEntries(structFields(ir, definition))).toEqual({
        "details.status": { kind: "string", exact: false },
        "details.score": { kind: "integer", exact: true },
        "details.seen": { kind: "timestamp", exact: true },
        // Not checked against Foundry, so treated like a string.
        "details.done": { kind: "boolean", exact: false },
    });
    expect(structFields(ir, definition, new Set(["details.status"])).get("details.status")).toEqual({
        kind: "string",
        exact: true,
    });
});

test("hints are needed only when a filter compares a struct field that needs one", () => {
    const structs = structFields(ir, definition);
    expect([...mentionedPaths(and(eq(field("details", "status"), "open"), gt(field("id"), "a")))]).toEqual([
        "details.status",
    ]);
    expect([...mentionedPaths(q.eq(q.field("row", "details", "seen"), q.literal(1)))]).toEqual([
        "details.seen",
    ]);
    expect(needsHints(structs, eq(field("details", "status"), "open"))).toBe(true);
    // Integers and timestamps need no hint, and neither do top-level properties or no filter.
    expect(
        needsHints(
            structs,
            gt(field("details", "score"), 1),
            q.eq(q.field("row", "details", "seen"), q.literal(1))
        )
    ).toBe(false);
    expect(needsHints(structs, eq(field("id"), "a"), undefined)).toBe(false);
    // Once every struct field is exact, nothing is left to ask about.
    expect(
        needsHints(
            structFields(ir, definition, new Set(["details.status", "details.done"])),
            eq(field("details", "status"), "open")
        )
    ).toBe(false);
});

test("a path is a property, a declared struct field, or nothing Foundry is sent", () => {
    const structs = structFields(ir, definition);
    expect(target(["id"], structs)).toMatchObject({
        identifier: { type: "property", apiName: "id" },
        exact: true,
    });
    expect(target(["details", "score"], structs)).toMatchObject({
        key: "details.score",
        identifier: { type: "structField", propertyApiName: "details", structFieldApiName: "score" },
        exact: true,
        kind: "integer",
    });
    for (const path of [
        ["location", "lat"],
        ["links", "target"],
        ["details", "missing"],
        ["details", "score", "x"],
    ])
        expect(target(path, structs)).toBeUndefined();
});

test("Selectable struct fields come from the object type's render hints", async () => {
    mocks.get.mockResolvedValue({
        properties: {
            id: { dataType: { type: "string" }, typeClasses: [{ kind: "render_hint", name: "SELECTABLE" }] },
            details: {
                dataType: {
                    type: "struct",
                    structFieldTypes: [
                        { apiName: "status", typeClasses: [{ kind: "render_hint", name: "SELECTABLE" }] },
                        { apiName: "note", typeClasses: [{ kind: "render_hint", name: "SORTABLE" }] },
                        { apiName: "score" },
                    ],
                },
            },
        },
    });
    const client = { ontologyRid: "ontology", fetch: vi.fn() } as unknown as OntologyClient;
    expect([...(await loadSelectableStructFields(client, "Task"))]).toEqual(["details.status"]);
    expect(mocks.get).toHaveBeenCalledWith(expect.anything(), "ontology", "Task");
});
