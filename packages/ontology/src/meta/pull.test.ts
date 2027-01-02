import { makeMetadataBackend } from "@party-stack/ontology-backend/meta";
import { Type } from "@party-stack/ontology-spec";
import { user, eq, field, selectField, sub } from "@party-stack/ontology-spec/query/ir";
import { expect, test } from "vite-plus/test";
import { pull } from "./pull.js";
import type { OntologyIR } from "@party-stack/ontology-spec";

test("metadata pull preserves the descriptor contract and transitive context/value definitions", async () => {
    const ir: OntologyIR = {
        displayName: "Example",
        description: "Contract metadata",
        types: [
            { name: "Alias", type: Type.reference({ name: "Identity" }) },
            { name: "Identity", type: Type.string({}) },
            {
                name: "Context",
                type: Type.struct({
                    fields: [
                        {
                            name: "workspace",
                            displayName: "Workspace",
                            type: Type.reference({ name: "Alias" }),
                        },
                    ],
                }),
            },
        ],
        user: Type.reference({ name: "Identity" }),
        context: { type: Type.reference({ name: "Context" }) },
        objectTypes: [
            {
                name: "Item",
                displayName: "Item",
                pluralDisplayName: "Items",
                primaryKey: "id",
                properties: [{ name: "id", displayName: "ID", type: Type.reference({ name: "Alias" }) }],
            },
        ],
        linkTypes: [],
        actionTypes: [],
        functions: [],
        policy: {
            objects: {
                select: [
                    sub("items", {
                        from: { source: { objectType: "Item" }, binding: "i" },
                        where: eq(field("i", "id"), user()),
                        select: [selectField("id", field("i", "id"))],
                    }),
                ],
            },
        },
    };
    const backend = makeMetadataBackend(ir);
    const { ontology: result, omitted } = await pull(backend, {
        includeOmitted: true,
        objectTypeNames: ["Item"],
        actionTypeNames: [],
        functionNames: [],
    });
    expect(omitted).toEqual([]);
    expect(result.displayName).toBe(ir.displayName);
    expect(result.description).toBe(ir.description);
    expect(result.context).toEqual(ir.context);
    expect(result.policy).toEqual(ir.policy);
    expect(new Set(result.types.map((t) => t.name))).toEqual(new Set(["Alias", "Identity", "Context"]));
    await expect(
        pull(backend, { objectTypeNames: [], actionTypeNames: [], functionNames: [] })
    ).rejects.toThrow(/incomplete|invalid/);
});
