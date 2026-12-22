import { describe, expect, it } from "vitest";
import { generateBuilders } from "./builders.js";
import type { OntologyIR } from "../ir/index.js";

describe("generateBuilders", () => {
    it("generates union variant builders for type-only schemas", () => {
        const schema: Pick<OntologyIR, "types"> = {
            types: [
                {
                    name: "Shape",
                    type: {
                        kind: "union",
                        value: {
                            variants: [
                                { name: "circle", type: { kind: "ref", value: { name: "CircleDef" } } },
                                { name: "square", type: { kind: "ref", value: { name: "SquareDef" } } },
                            ],
                        },
                    },
                },
            ],
        };

        expect(generateBuilders(schema, { exportName: "o" })).toMatchInlineSnapshot(`
          "import * as t from "./types.js";

          export const Shape = { circle: <const Value extends Extract<t.Shape, { kind: "circle" }>["value"]>(value: Value) => ({ kind: "circle" as const, value }), square: <const Value extends Extract<t.Shape, { kind: "square" }>["value"]>(value: Value) => ({ kind: "square" as const, value }) };

          export const o = { Shape };"
        `);
    });

    it("can promote union variant builders", () => {
        const schema: Pick<OntologyIR, "types"> = {
            types: [
                {
                    name: "Shape",
                    type: {
                        kind: "union",
                        value: {
                            variants: [
                                { name: "circle", type: { kind: "ref", value: { name: "CircleDef" } } },
                                { name: "square", type: { kind: "ref", value: { name: "SquareDef" } } },
                            ],
                        },
                    },
                },
            ],
        };

        expect(generateBuilders(schema, { exportName: "o", promoted: "Shape" })).toContain(
            "export const o = { circle, square };"
        );
    });
    it("uses model aliases, quotes provider variants and checks names before promotion", () => {
        const schema: Pick<OntologyIR, "types"> = {
            types: [
                {
                    name: "Record",
                    type: {
                        kind: "union",
                        value: {
                            variants: ["in-progress", "__proto__", "default"].map((name) => ({
                                name,
                                type: { kind: "string", value: {} },
                            })),
                        },
                    },
                },
            ],
        };
        const builders = generateBuilders(schema, { exportName: "o" });
        expect(builders).toContain("Extract<t.Record2,");
        expect(builders).toContain('"in-progress":');
        expect(builders).toContain('["__proto__"]:');
        expect(() => generateBuilders(schema, { exportName: "o", promoted: "Record" })).toThrow(
            "in-progress"
        );
        expect(() => generateBuilders(schema, { exportName: "Record" })).toThrow("Duplicate builder");
        expect(() => generateBuilders(schema, { exportName: "switch" })).toThrow("Reserved export");
    });
});
