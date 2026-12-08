import { assert, it } from "@effect/vitest";
import { Effect, Exit, Layer } from "effect";
import { fakeNpmCli, fakeRegistry, testPackage } from "./testing/index.js";
import { matches, setup } from "./index.js";

const publisher = { repository: "acme/tools", workflow: "publish.yml" };
const trustedBy = (repository: string, file: string) => [{ type: "github", repository, file }];

const run = (
    packages: ReadonlyArray<string>,
    npm: ReturnType<typeof fakeNpmCli>,
    versions: Record<string, ReadonlyArray<string>>,
    dryRun = false
) =>
    setup({
        publisher,
        packages: packages.map((name) => testPackage(name)),
        dryRun,
        pause: Effect.void,
    }).pipe(Effect.provide(Layer.mergeAll(npm.layer, fakeRegistry({ versions }))));

it.effect("reserves new packages, trusts those without a publisher, then disallows tokens for each", () =>
    Effect.gen(function* () {
        const npm = fakeNpmCli({ trust: { "@acme/done": trustedBy("acme/tools", "publish.yml") } });
        const result = yield* run(["@acme/done", "@acme/existing", "@acme/new"], npm, {
            "@acme/done": ["1.0.0"],
            "@acme/existing": ["1.0.0"],
        });
        assert.deepStrictEqual(npm.calls, [
            "disallow tokens @acme/done",
            "trust @acme/existing",
            "disallow tokens @acme/existing",
            "placeholder @acme/new",
            "trust @acme/new",
            "disallow tokens @acme/new",
        ]);
        assert.deepStrictEqual(result.alreadyTrusted, ["@acme/done"]);
        assert.deepStrictEqual(result.tokensDisallowed, ["@acme/done", "@acme/existing", "@acme/new"]);
        assert.deepStrictEqual(result.trusted, ["@acme/existing", "@acme/new"]);
        assert.deepStrictEqual(result.placeholders, ["@acme/new"]);
    })
);

it.effect("only disallows tokens again on a second run, since npm can't report that setting", () =>
    Effect.gen(function* () {
        const npm = fakeNpmCli();
        const versions = { "@acme/existing": ["1.0.0"] };
        yield* run(["@acme/existing"], npm, versions);
        npm.calls.length = 0;
        const result = yield* run(["@acme/existing"], npm, versions);
        assert.deepStrictEqual(npm.calls, ["disallow tokens @acme/existing"]);
        assert.deepStrictEqual(result.alreadyTrusted, ["@acme/existing"]);
    })
);

it.effect("changes nothing in a dry run, and reports what it would do", () =>
    Effect.gen(function* () {
        const npm = fakeNpmCli();
        const result = yield* run(
            ["@acme/existing", "@acme/new"],
            npm,
            { "@acme/existing": ["1.0.0"] },
            true
        );
        assert.deepStrictEqual(npm.calls, []);
        assert.deepStrictEqual(result.trusted, ["@acme/existing", "@acme/new"]);
        assert.deepStrictEqual(result.placeholders, ["@acme/new"]);
        assert.deepStrictEqual(result.tokensDisallowed, ["@acme/existing", "@acme/new"]);
    })
);

it.effect("leaves a package with a different trusted publisher alone, tokens included, then names it", () =>
    Effect.gen(function* () {
        const npm = fakeNpmCli({ trust: { "@acme/other": trustedBy("someone/else", "release.yml") } });
        const exit = yield* Effect.exit(
            run(["@acme/other", "@acme/existing"], npm, {
                "@acme/other": ["1.0.0"],
                "@acme/existing": ["1.0.0"],
            })
        );
        assert.deepStrictEqual(npm.calls, ["trust @acme/existing", "disallow tokens @acme/existing"]);
        assert.isTrue(Exit.isFailure(exit));
        assert.match(String(exit), /@acme\/other trusts github, someone\/else, release.yml/);
    })
);

it.effect("asks for 2FA in the terminal once, when npm needs a one-time password", () =>
    Effect.gen(function* () {
        const npm = fakeNpmCli({ needsOtp: true });
        yield* run(["@acme/a", "@acme/b"], npm, { "@acme/a": ["1.0.0"], "@acme/b": ["1.0.0"] });
        assert.deepStrictEqual(npm.calls, [
            "authenticate @acme/a",
            "trust @acme/a",
            "disallow tokens @acme/a",
            "trust @acme/b",
            "disallow tokens @acme/b",
        ]);
    })
);

it.effect("needs npm 11.15 or later, and an npm login", () =>
    Effect.gen(function* () {
        const old = yield* Effect.exit(run(["@acme/a"], fakeNpmCli({ version: "11.9.0" }), {}));
        assert.match(String(old), /npm 11\.9\.0 has no `npm trust`/);
        const loggedOut = yield* Effect.exit(run(["@acme/a"], fakeNpmCli({ user: null }), {}));
        assert.match(String(loggedOut), /npm login/);
    })
);

it("matches only the same repository and workflow file, without an environment", () => {
    assert.isTrue(matches({ type: "github", repository: "Acme/Tools", file: "publish.yml" }, publisher));
    assert.isFalse(matches({ type: "github", repository: "acme/tools", file: "release.yml" }, publisher));
    assert.isFalse(matches({ type: "github", repository: "acme/other", file: "publish.yml" }, publisher));
    assert.isFalse(
        matches(
            { type: "github", repository: "acme/tools", file: "publish.yml", environment: "npm" },
            publisher
        )
    );
    assert.isFalse(matches({ type: "gitlab", repository: "acme/tools", file: "publish.yml" }, publisher));
});
