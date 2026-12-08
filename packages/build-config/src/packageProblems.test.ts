import { describe, expect, it } from "vite-plus/test";
import { packageProblems } from "./packageProblems.js";

const exports = { ".": "./lib/index.js" };

describe("packageProblems", () => {
    it("asks a package that can be imported to declare sideEffects", () => {
        expect(packageProblems({ exports })).toHaveLength(1);
        expect(packageProblems({ main: "./index.js" })).toHaveLength(1);
        expect(packageProblems({ module: "./index.mjs" })).toHaveLength(1);
    });

    it("accepts true, false, or a list of files", () => {
        expect(packageProblems({ exports, sideEffects: false })).toEqual([]);
        expect(packageProblems({ exports, sideEffects: true })).toEqual([]);
        expect(packageProblems({ exports, sideEffects: ["./lib/polyfill.js", "*.css"] })).toEqual([]);
    });

    it("rejects a value bundlers can't read", () => {
        expect(packageProblems({ exports, sideEffects: [] })).toHaveLength(1);
        expect(packageProblems({ exports, sideEffects: "false" })).toHaveLength(1);
        expect(packageProblems({ exports, sideEffects: [false] })).toHaveLength(1);
    });

    it("skips a package that can't be imported, such as an app", () => {
        expect(packageProblems({})).toEqual([]);
    });
});
