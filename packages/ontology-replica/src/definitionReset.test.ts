import { stringChoices } from "@party-stack/ontology-spec";
import { Type, type OntologyIR } from "@party-stack/ontology-spec";
import { expect, test } from "vite-plus/test";
import { planDefinitionReset } from "./reset.js";

const status = (options: readonly string[]) => ({
    name: "Status",
    type: Type.string({
        ...stringChoices(options.map((value) => ({ value }))),
    }),
});
const objectType = (name: string, properties: OntologyIR["objectTypes"][number]["properties"]) => ({
    name,
    displayName: name,
    pluralDisplayName: `${name}s`,
    primaryKey: "id",
    properties: [{ name: "id", displayName: "Id", type: Type.string({}) }, ...properties],
});
const task = objectType("Task", [
    { name: "status", displayName: "Status", type: Type.reference({ name: "Status" }) },
]);
const note = objectType("Note", [{ name: "body", displayName: "Body", type: Type.string({}) }]);
const definition = (parts: Partial<OntologyIR>): OntologyIR => ({
    types: [],
    linkTypes: [],
    actionTypes: [],
    functions: [],
    objectTypes: [],
    ...parts,
});

test("gaining an object type, and the value types it brings, keeps every other type's rows", () => {
    const before = definition({ objectTypes: [note] });
    const after = definition({ types: [status(["open", "done"])], objectTypes: [note, task] });
    expect(planDefinitionReset(before, after)).toEqual({ kind: "none" });
});

test("losing an object type clears only that type", () => {
    const before = definition({ types: [status(["open"])], objectTypes: [note, task] });
    const after = definition({ objectTypes: [note] });
    expect(planDefinitionReset(before, after)).toEqual({ kind: "types", types: new Set(["Task"]) });
});

test("a changed value type clears only the types that reach it", () => {
    const before = definition({ types: [status(["open"])], objectTypes: [note, task] });
    const after = definition({ types: [status(["open", "done"])], objectTypes: [note, task] });
    expect(planDefinitionReset(before, after)).toEqual({ kind: "types", types: new Set(["Task"]) });
});
