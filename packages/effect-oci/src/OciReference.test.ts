import { assert, describe, it } from "@effect/vitest";
import { Result } from "effect";
import { parseResult } from "./OciReference.js";

const parsed = (input: string) => {
    const result = parseResult(input);
    assert.isTrue(Result.isSuccess(result), input);
    return Result.getOrThrow(result);
};

describe("OciReference", () => {
    it("reads registries, repositories, tags and digests", () => {
        const digest = `sha256:${"a".repeat(64)}`;
        const cases: Array<[string, string, string, string | undefined, string | undefined]> = [
            ["node", "docker.io", "library/node", undefined, undefined],
            ["node:24", "docker.io", "library/node", "24", undefined],
            ["acme/app:1.0", "docker.io", "acme/app", "1.0", undefined],
            ["index.docker.io/acme/app", "docker.io", "acme/app", undefined, undefined],
            ["ghcr.io/acme/tools/app:1.2.3", "ghcr.io", "acme/tools/app", "1.2.3", undefined],
            ["localhost:5000/app", "localhost:5000", "app", undefined, undefined],
            ["localhost/app:dev", "localhost", "app", "dev", undefined],
            [`ghcr.io/acme/app@${digest}`, "ghcr.io", "acme/app", undefined, digest],
            [`ghcr.io/acme/app:1.0@${digest}`, "ghcr.io", "acme/app", "1.0", digest],
            ["[::1]:5000/app", "[::1]:5000", "app", undefined, undefined],
        ];
        for (const [input, registry, repository, tag, expectedDigest] of cases) {
            const reference = parsed(input);
            assert.deepStrictEqual(
                [reference.registry, reference.repository, reference.tag, reference.digest],
                [registry, repository, tag, expectedDigest],
                input
            );
        }
    });

    it("prints a reference that parses back to itself", () => {
        for (const input of ["ghcr.io/acme/app:1.0", "localhost:5000/a/b", "node:24"]) {
            const reference = parsed(input);
            assert.deepStrictEqual(parsed(reference.toString()), reference);
        }
        assert.strictEqual(parsed("node").identifier, "latest");
    });

    it("rejects malformed references", () => {
        for (const input of ["ghcr.io/Acme/app", "app:bad tag", "ghcr.io/app@sha256:short", "", "ghcr.io/"])
            assert.isTrue(Result.isFailure(parseResult(input)), input);
    });
});
