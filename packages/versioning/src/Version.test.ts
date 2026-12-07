import { assert, describe, it } from "@effect/vitest";
import { Array as Arr, Schema } from "effect";
import { Version, VersionOrder } from "./index.js";

const version = (major: number, minor: number, patch: number, ...prerelease: Array<string | number>) =>
    new Version({ major, minor, patch, prerelease });

describe("Version", () => {
    it("formats without build metadata", () => {
        assert.strictEqual(version(1, 20261206, 3).toString(), "1.20261206.3");
        assert.strictEqual(
            version(1, 20261206, 4, "rc", 2, "gabc12345").toString(),
            "1.20261206.4-rc.2.gabc12345"
        );
    });

    it("orders by SemVer precedence", () => {
        // The precedence example from the SemVer specification.
        const ascending = [
            version(1, 0, 0, "alpha"),
            version(1, 0, 0, "alpha", 1),
            version(1, 0, 0, "alpha", "beta"),
            version(1, 0, 0, "beta"),
            version(1, 0, 0, "beta", 2),
            version(1, 0, 0, "beta", 11),
            version(1, 0, 0, "rc", 1),
            version(1, 0, 0),
            version(1, 20261206, 0),
            version(1, 20261206, 1, "rc", 1, "gffffffff"),
            version(1, 20261206, 1, "rc", 2, "g00000000"),
            version(1, 20261206, 1),
            version(1, 20261207, 0),
            version(2, 0, 0),
        ];
        assert.deepStrictEqual(Arr.sort([...ascending].reverse(), VersionOrder), ascending);
    });

    it("rejects identifiers that are not valid SemVer", () => {
        const decode = Schema.decodeUnknownExit(Version);
        const valid = { major: 1, minor: 0, patch: 0, prerelease: ["rc", 1] };
        assert.isTrue(decode(valid)._tag === "Success");
        for (const prerelease of [["01"], ["a.b"], [""], [-1]]) {
            assert.isTrue(decode({ ...valid, prerelease })._tag === "Failure", JSON.stringify(prerelease));
        }
    });
});
