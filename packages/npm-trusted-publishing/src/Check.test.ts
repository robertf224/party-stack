import { assert, it } from "@effect/vitest";
import { Effect, Exit, Layer } from "effect";
import { fakeOidc, fakeRegistry, testPackage } from "./testing/index.js";
import { check } from "./index.js";

const packages = [
    testPackage("@acme/published"),
    testPackage("@acme/bumped", "2.0.0"),
    testPackage("@acme/new"),
];
const versions = { "@acme/published": ["1.0.0"], "@acme/bumped": ["1.0.0"] };

const run = (
    options: { readonly trusted?: ReadonlyArray<string>; readonly idToken?: string | null },
    allowTokenFallback = false
) =>
    check({ packages, allowTokenFallback, setupCommand: "vp run npm-trusted-publishing-setup" }).pipe(
        Effect.provide(
            Layer.mergeAll(fakeRegistry({ versions, trusted: options.trusted }), fakeOidc(options.idToken))
        )
    );

it.effect("checks only the packages with a version npm doesn't have", () =>
    Effect.gen(function* () {
        const exit = yield* Effect.exit(run({ trusted: ["@acme/bumped"] }));
        assert.isTrue(Exit.isFailure(exit));
        const message = String(exit);
        assert.match(message, /@acme\/new isn't on npm yet/);
        assert.notMatch(message, /@acme\/bumped doesn't trust/);
        assert.notMatch(message, /@acme\/published/);
        assert.match(message, /vp run npm-trusted-publishing-setup/);
    })
);

it.effect("fails for a package that doesn't trust this job", () =>
    Effect.gen(function* () {
        const result = yield* Effect.flip(run({ trusted: [] }));
        assert.match(result.message, /@acme\/bumped doesn't trust this workflow/);
        assert.match(result.message, /npm answered 404: No trusted publisher matches/);
    })
);

it.effect("passes when every package to publish trusts this job", () =>
    Effect.gen(function* () {
        const result = yield* check({
            packages: [testPackage("@acme/bumped", "2.0.0")],
            allowTokenFallback: false,
            setupCommand: "vp run npm-trusted-publishing-setup",
        }).pipe(
            Effect.provide(Layer.mergeAll(fakeRegistry({ versions, trusted: ["@acme/bumped"] }), fakeOidc()))
        );
        assert.deepStrictEqual(result, {
            releasing: ["@acme/bumped"],
            missing: [],
            untrusted: [],
            checkedTrust: true,
        });
    })
);

it.effect("passes when nothing has a version to publish, even without an OIDC token", () =>
    Effect.gen(function* () {
        const result = yield* check({
            packages: [testPackage("@acme/published")],
            allowTokenFallback: false,
            setupCommand: "vp run npm-trusted-publishing-setup",
        }).pipe(Effect.provide(Layer.mergeAll(fakeRegistry({ versions }), fakeOidc(null))));
        assert.deepStrictEqual(result.releasing, []);
    })
);

it.effect("fails without an OIDC token, since it can't tell whether npm trusts the job", () =>
    Effect.gen(function* () {
        const error = yield* Effect.flip(run({ trusted: ["@acme/bumped"], idToken: null }));
        assert.match(error.message, /id-token: write/);
    })
);

it.effect("only warns while a token still publishes what isn't set up", () =>
    Effect.gen(function* () {
        const result = yield* run({ trusted: [] }, true);
        assert.deepStrictEqual(result.missing, ["@acme/new"]);
        assert.deepStrictEqual(result.untrusted, ["@acme/bumped"]);
    })
);
