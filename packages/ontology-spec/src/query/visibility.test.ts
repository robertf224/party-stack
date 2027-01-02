import { expect, expectTypeOf, it } from "vitest";
import * as s from "../author.js";
import { actionReadProperties, field, literal, selectCase, selectField, sub } from "./ir.js";
import type { PolicyDef } from "../ir/generated/types.js";

const objectTypes = {
    Entry: s.objectType({
        primaryKey: "key",
        properties: { key: s.string(), title: s.string(), detail: s.string() },
    }),
};
const from = { source: { objectType: "Entry" }, binding: "e" } as const;
const title = selectField("title", field("e", "title"));
const detail = selectField("detail", field("e", "detail"));

it("requires only fields selected by all grants, including the implicit empty else", () => {
    const definition = s.ontology({
        objectTypes,
        policy: {
            objects: {
                select: [
                    sub("a", { from, select: [title, detail] }),
                    sub("b", {
                        from,
                        select: [
                            title,
                            selectCase({ branches: [{ condition: literal(true), select: [detail] }] }),
                        ],
                    }),
                ],
            },
        },
    });
    expectTypeOf<typeof definition.Type.objectTypes.Entry.readable>().toEqualTypeOf<"key" | "title">();
    expect(actionReadProperties(definition).get("Entry")).toEqual(new Set(["key", "title"]));
});

it("does not infer a permission from a dynamic policy, a possible field or an ancestor grant", () => {
    const fields = ["title", "detail"];
    const selections = fields.map((name) => selectField(name, field("e", name)));
    const dynamic = s.ontology({
        objectTypes,
        policy: { objects: { select: [sub("root", { from, select: selections })] } },
    });
    const external = (policy: PolicyDef) => s.ontology({ objectTypes, policy });
    const nested = s.ontology({
        objectTypes,
        policy: {
            objects: {
                select: [
                    sub("root", {
                        from,
                        select: [
                            title,
                            sub("child", {
                                from: { source: { objectType: "Entry" }, binding: "child" },
                                select: [selectField("title", field("child", "title")), detail],
                            }),
                        ],
                    }),
                ],
            },
        },
    });
    expectTypeOf<typeof dynamic.Type.objectTypes.Entry.readable>().toEqualTypeOf<"key">();
    expectTypeOf<
        ReturnType<typeof external>["Type"]["objectTypes"]["Entry"]["readable"]
    >().toEqualTypeOf<"key">();
    expectTypeOf<typeof nested.Type.objectTypes.Entry.readable>().toEqualTypeOf<"key" | "title">();
    expect(actionReadProperties(nested).get("Entry")).toEqual(new Set(["key", "title"]));
});
