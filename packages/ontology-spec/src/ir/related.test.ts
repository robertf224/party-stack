import { describe, expect, it } from "vitest";
import { Expression as IRExpression, TypeDef as Type } from "./generated/builders.js";
import { validate } from "./validate.js";
import type { Expression, OntologyIR, TypeDef } from "./generated/types.js";

const person = IRExpression.lookup({
    reference: IRExpression.inputReference({ name: "person" }),
});
const related = (link: string, source: Expression = person) => IRExpression.related({ source, link });
const name = (source: Expression) => IRExpression.getAt({ source, path: ["name"] });
const names = (source: Expression) =>
    IRExpression.map({
        source,
        binding: "person",
        body: name(IRExpression.localReference({ name: "person" })),
    });

function model(defaultValue: Expression, type: TypeDef): OntologyIR {
    return {
        types: [],
        functions: [],
        objectTypes: [
            {
                name: "Person",
                displayName: "Person",
                pluralDisplayName: "People",
                primaryKey: "id",
                properties: [
                    { name: "id", displayName: "ID", type: Type.string({}) },
                    { name: "name", displayName: "Name", type: Type.string({}) },
                    { name: "managerId", displayName: "Manager", type: Type.string({}) },
                ],
            },
        ],
        linkTypes: [
            {
                id: "personManager",
                source: { objectType: "Person", name: "reports", displayName: "Reports" },
                target: { objectType: "Person", name: "manager", displayName: "Manager" },
                foreignKey: "managerId",
                cardinality: "many",
            },
        ],
        actionTypes: [
            {
                name: "inspect",
                displayName: "Inspect",
                logic: [],
                parameters: [
                    {
                        name: "person",
                        displayName: "Person",
                        type: Type.objectReference({ objectType: "Person" }),
                    },
                    { name: "result", displayName: "Result", type, defaultValue },
                ],
            },
        ],
    };
}

describe("related expression typing", () => {
    it("infers a to-one target in the foreign-key direction", () => {
        expect(validate(model(name(related("manager")), Type.string({}))).kind).toBe("ok");
    });

    it("infers a list and its object bindings in the to-many direction", () => {
        expect(
            validate(model(names(related("reports")), Type.list({ elementType: Type.string({}) }))).kind
        ).toBe("ok");
    });

    it("keeps related objects typed through nested maps and traversals", () => {
        const mapped = IRExpression.map({
            source: related("reports"),
            binding: "report",
            body: names(related("reports", IRExpression.localReference({ name: "report" }))),
        });
        expect(
            validate(model(mapped, Type.list({ elementType: Type.list({ elementType: Type.string({}) }) })))
                .kind
        ).toBe("ok");
        expect(validate(model(mapped, Type.list({ elementType: Type.string({}) }))).kind).toBe("err");
    });

    it("preserves object identity when a map returns its related object", () => {
        const identity = IRExpression.map({
            source: related("reports"),
            binding: "report",
            body: IRExpression.localReference({ name: "report" }),
        });
        expect(validate(model(names(identity), Type.list({ elementType: Type.string({}) }))).kind).toBe("ok");
    });

    it("rejects collection traversal used as a scalar field or scalar default", () => {
        expect(validate(model(name(related("reports")), Type.string({}))).kind).toBe("err");
        expect(validate(model(names(related("reports")), Type.string({}))).kind).toBe("err");
        expect(
            validate(model(names(related("manager")), Type.list({ elementType: Type.string({}) }))).kind
        ).toBe("err");
    });

    it("validates target fields and link names in either direction", () => {
        expect(
            validate(model(names(related("missing")), Type.list({ elementType: Type.string({}) }))).kind
        ).toBe("err");
        const badField = IRExpression.map({
            source: related("reports"),
            binding: "report",
            body: IRExpression.getAt({
                source: IRExpression.localReference({ name: "report" }),
                path: ["missing"],
            }),
        });
        expect(validate(model(badField, Type.list({ elementType: Type.string({}) }))).kind).toBe("err");
    });

    it("reports missing target definitions without throwing during list inference", () => {
        const identity = IRExpression.map({
            source: related("reports"),
            binding: "report",
            body: IRExpression.localReference({ name: "report" }),
        });
        const ir = model(identity, Type.list({ elementType: Type.unknown({}) }));
        ir.objectTypes = [];
        expect(validate(ir).kind).toBe("err");
    });
});
