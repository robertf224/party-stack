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
                                { name: "circle", type: { kind: "reference", value: { name: "CircleDef" } } },
                                { name: "square", type: { kind: "reference", value: { name: "SquareDef" } } },
                            ],
                        },
                    },
                },
            ],
        };

        const result = generateBuilders(schema);
        expect(result).toContain("export type Shape = t.Shape");
        expect(result).toContain("export const Shape = { circle:");
        expect(result).toContain('kind: "square" as const');
        expect(result).not.toContain("export const o =");
    });

    it("uses model aliases, quotes provider variants", () => {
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
        const builders = generateBuilders(schema);
        expect(builders).toContain("Extract<t.Record2,");
        expect(builders).toContain('"in-progress":');
        expect(builders).toContain('["__proto__"]:');
        expect(builders).toContain("export const Record2 =");
    });
});
