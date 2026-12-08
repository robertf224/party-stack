/** In-memory stand-ins for npm and GitHub, for testing code that sets up or checks trusted publishing. */
import { Effect, Layer, Option } from "effect";
import { NeedsOtp } from "../Errors.js";
import { NpmCli, type TrustConfig } from "../NpmCli.js";
import { type Exchange, GitHubOidc, NpmRegistry, type TrustedRelease } from "../Registry.js";
import type { Package } from "../Packages.js";

/** A published package's description, with defaults for what tests rarely care about. */
export const testPackage = (name: string, version = "1.0.0"): Package => ({
    name,
    version,
    license: "MIT",
    repository: undefined,
    platformOf: undefined,
});

/** The ID token `fakeOidc` hands out by default, which `fakeRegistry` accepts. */
export const TEST_ID_TOKEN = "test-id-token";

/**
 * A registry with `versions` of each package, where jobs may publish the `trusted` packages, and
 * whose latest versions came from `releasedBy` through trusted publishing.
 */
export const fakeRegistry = (options: {
    readonly versions: Readonly<Record<string, ReadonlyArray<string>>>;
    readonly trusted?: ReadonlyArray<string>;
    readonly releasedBy?: Readonly<Record<string, TrustedRelease>>;
}) =>
    Layer.succeed(
        NpmRegistry,
        NpmRegistry.of({
            versions: (name) => Effect.succeed(Option.fromNullishOr(options.versions[name])),
            trustedRelease: (name) => Effect.succeed(Option.fromNullishOr(options.releasedBy?.[name])),
            exchange: (name, idToken) =>
                Effect.succeed<Exchange>(
                    idToken === TEST_ID_TOKEN && (options.trusted ?? []).includes(name)
                        ? { trusted: true }
                        : { trusted: false, status: 404, message: "No trusted publisher matches" }
                ),
        })
    );

/** GitHub's OIDC tokens: a job with `id-token: write`, or, with `null`, one without. */
export const fakeOidc = (idToken: string | null = TEST_ID_TOKEN) =>
    Layer.succeed(GitHubOidc, GitHubOidc.of({ npmIdToken: Effect.succeed(Option.fromNullishOr(idToken)) }));

/**
 * An npm CLI over in-memory trusted publishers that records each change in `calls`. With
 * `needsOtp`, reading trust needs a one-time password until the user authenticates once.
 */
export const fakeNpmCli = (
    options: {
        readonly version?: string;
        readonly user?: string | null;
        readonly trust?: Readonly<Record<string, ReadonlyArray<TrustConfig>>>;
        readonly needsOtp?: boolean;
    } = {}
) => {
    const calls: Array<string> = [];
    const trust = new Map(Object.entries(options.trust ?? {}));
    let needsOtp = options.needsOtp ?? false;
    const layer = Layer.succeed(
        NpmCli,
        NpmCli.of({
            version: Effect.succeed(options.version ?? "11.21.3"),
            whoami: Effect.succeed(
                Option.fromNullishOr(options.user === undefined ? "maintainer" : options.user)
            ),
            trustList: (name) =>
                Effect.suspend(() =>
                    needsOtp
                        ? Effect.fail(new NeedsOtp({ message: "npm needs a one-time password" }))
                        : Effect.succeed(trust.get(name) ?? [])
                ),
            authenticate: (name) =>
                Effect.sync(() => {
                    calls.push(`authenticate ${name}`);
                    needsOtp = false;
                }),
            trustGitHub: (name, { repository, workflow }) =>
                Effect.sync(() => {
                    calls.push(`trust ${name}`);
                    trust.set(name, [{ type: "github", repository, file: workflow }]);
                }),
            disallowTokens: (name) => Effect.sync(() => void calls.push(`disallow tokens ${name}`)),
            publishPlaceholder: (pkg) => Effect.sync(() => void calls.push(`placeholder ${pkg.name}`)),
        })
    );
    return { layer, calls };
};
