import { o } from "@party-stack/ontology-spec";
import { beforeEach, expect, test, vi } from "vite-plus/test";
import { hasStructProperties, loadSelectableStructFields, structFields, target } from "./structFields.js";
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
        { name: "id", displayName: "ID", type: o.string({}) },
        { name: "location", displayName: "Location", type: o.optional({ type: o.geopoint({}) }) },
        {
            name: "links",
            displayName: "Links",
            type: o.list({
                elementType: o.struct({
                    fields: [{ name: "target", displayName: "Target", type: o.string({}) }],
                }),
            }),
        },
        {
            name: "details",
            displayName: "Details",
            type: o.optional({
                type: o.struct({
                    fields: [
                        { name: "status", displayName: "Status", type: o.optional({ type: o.string({}) }) },
                        { name: "score", displayName: "Score", type: o.optional({ type: o.integer({}) }) },
                        { name: "seen", displayName: "Seen", type: o.optional({ type: o.timestamp({}) }) },
                        { name: "done", displayName: "Done", type: o.optional({ type: o.boolean({}) }) },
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
    expect(hasStructProperties(ir, definition)).toBe(true);
    expect(hasStructProperties(ir, { ...definition, properties: definition.properties.slice(0, 2) })).toBe(
        false
    );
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
