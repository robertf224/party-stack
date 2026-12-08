import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { LocalRepository } from "@party-stack/effect-git";
import { Effect, FileSystem, Layer, Option, Path } from "effect";
import { application, applicationId, readApplications } from "./Application.js";

/**
 * A pnpm workspace with a web app that has a display name and an API that has none. A test fixture's
 * package.json and an installed package outside the workspace's globs aren't applications.
 */
const repository = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    const write = (file: string, json: object) =>
        fs
            .makeDirectory(path.dirname(path.join(root, file)), { recursive: true })
            .pipe(Effect.andThen(fs.writeFileString(path.join(root, file), JSON.stringify(json))));
    yield* write("package.json", { name: "acme", private: true });
    yield* write("apps/web/package.json", { name: "@acme/web", displayName: "Web app" });
    yield* write("apps/api/package.json", { name: "@acme/api" });
    yield* write("apps/web/node_modules/@acme/docs/package.json", { name: "@acme/docs" });
    yield* write("apps/web/test/fixture/package.json", { name: "@acme/fixture" });
    yield* fs.writeFileString(
        path.join(root, "pnpm-workspace.yaml"),
        'packages:\n    - "apps/**"\n    - "!**/test/**"\n'
    );
    return Layer.succeed(LocalRepository, {
        gitDirectory: path.join(root, ".git"),
        workTree: Option.some(root),
    });
});

describe("Application", () => {
    it("takes the id from the package name, without its scope, and the label from displayName", () => {
        assert.strictEqual(applicationId("@acme/studio"), "studio");
        assert.strictEqual(applicationId("studio"), "studio");
        assert.deepStrictEqual(application({ name: "@acme/web", displayName: "Web app" }), {
            id: "web",
            label: "Web app",
        });
        assert.deepStrictEqual(application({ name: "@acme/api" }), { id: "api", label: "api" });
    });

    it.effect("finds the workspace's packages by name, in the order given", () =>
        Effect.gen(function* () {
            const local = yield* repository;
            const found = yield* readApplications(["@acme/api", "@acme/web"]).pipe(Effect.provide(local));
            assert.deepStrictEqual(found, [
                { id: "api", label: "api" },
                { id: "web", label: "Web app" },
            ]);
            for (const outside of ["@acme/docs", "@acme/fixture"]) {
                const missing = yield* readApplications([outside]).pipe(Effect.provide(local), Effect.flip);
                assert.include(missing.message, outside);
            }
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
    );
});
