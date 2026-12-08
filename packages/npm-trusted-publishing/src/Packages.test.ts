import { assert, it } from "@effect/vitest";
import { publishedPackages } from "./index.js";

it("publishes every package that isn't private", () => {
    const packages = publishedPackages([
        { name: "@acme/tasks", version: "1.2.0", license: "MIT" },
        { name: "@acme/internal", version: "1.0.0", private: true },
        // The workspace root, without a name or version.
        { private: true },
    ]);
    assert.deepStrictEqual(
        packages.map(({ name, version }) => `${name}@${version}`),
        ["@acme/tasks@1.2.0"]
    );
});

it("adds one platform package per napi-rs target, named as napi-rs names them", () => {
    const packages = publishedPackages([
        {
            name: "@acme/native",
            version: "0.3.0",
            napi: { targets: ["aarch64-apple-darwin", "x86_64-unknown-linux-gnu", "x86_64-pc-windows-msvc"] },
        },
    ]);
    assert.deepStrictEqual(
        packages.map(({ name, version, platformOf }) => [name, version, platformOf]),
        [
            ["@acme/native", "0.3.0", undefined],
            ["@acme/native-darwin-arm64", "0.3.0", "@acme/native"],
            ["@acme/native-linux-x64-gnu", "0.3.0", "@acme/native"],
            ["@acme/native-win32-x64-msvc", "0.3.0", "@acme/native"],
        ]
    );
});

it("names platform packages after napi.packageName when it's set", () => {
    const [, platform] = publishedPackages([
        {
            name: "@acme/native",
            version: "1.0.0",
            napi: { packageName: "@acme/bin", targets: ["aarch64-apple-darwin"] },
        },
    ]);
    assert.strictEqual(platform?.name, "@acme/bin-darwin-arm64");
});
