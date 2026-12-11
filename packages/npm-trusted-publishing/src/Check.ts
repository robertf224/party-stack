import { Console, Effect, Option } from "effect";
import { NpmError } from "./Errors.js";
import { GitHubOidc, NpmRegistry } from "./Registry.js";
import type { Package } from "./Packages.js";

export interface CheckOptions {
    readonly packages: ReadonlyArray<Package>;
    /** Only warn, while a token still publishes the packages trusted publishing can't. */
    readonly allowTokenFallback: boolean;
    /** The command that fixes what the check finds, for its message. */
    readonly setupCommand: string;
}

export interface CheckResult {
    /** Packages with a version to publish. */
    readonly releasing: ReadonlyArray<string>;
    /** Of those, packages npm doesn't have yet. */
    readonly missing: ReadonlyArray<string>;
    /** Of those, packages npm has whose trusted publisher doesn't match this job. */
    readonly untrusted: ReadonlyArray<string>;
    /** Whether trust was checked, which needs a GitHub Actions job with `id-token: write`. */
    readonly checkedTrust: boolean;
}

/**
 * Checks, before publishing, that npm will accept every package with a version to publish through
 * trusted publishing: that npm has the package, since it can only trust publishers of existing
 * packages, and that the package trusts this job. It asks npm the way `npm publish` does, by
 * exchanging the job's OIDC token.
 */
export const check = Effect.fnUntraced(function* (options: CheckOptions) {
    const registry = yield* NpmRegistry;
    const oidc = yield* GitHubOidc;

    const states = yield* Effect.forEach(
        options.packages,
        (pkg) =>
            Effect.map(registry.versions(pkg.name), (versions) => ({
                pkg,
                exists: Option.isSome(versions),
                releasing: Option.match(versions, {
                    onNone: () => true,
                    onSome: (published) => !published.includes(pkg.version),
                }),
            })),
        { concurrency: 8 }
    );
    const releasing = states.filter((state) => state.releasing);
    if (releasing.length === 0) {
        yield* Console.log("No package has a version to publish.");
        return { releasing: [], missing: [], untrusted: [], checkedTrust: false } satisfies CheckResult;
    }
    const missing = releasing.filter((state) => !state.exists).map((state) => state.pkg.name);

    const idToken = yield* oidc.npmIdToken;
    const untrusted = Option.isNone(idToken)
        ? []
        : yield* Effect.forEach(
              releasing.filter((state) => state.exists),
              (state) =>
                  Effect.map(registry.exchange(state.pkg.name, idToken.value), (exchange) =>
                      exchange.trusted ? [] : [{ name: state.pkg.name, exchange }]
                  ),
              { concurrency: 8 }
          ).pipe(Effect.map((results) => results.flat()));

    yield* Console.log(
        `To publish: ${releasing.map((state) => `${state.pkg.name}@${state.pkg.version}`).join(", ")}`
    );
    const problems = [
        ...missing.map((name) => `${name} isn't on npm yet, so it can't have a trusted publisher.`),
        // npm's own answer says why, such as a mismatched repository or a missing publisher.
        ...untrusted.map(
            ({ name, exchange }) =>
                `${name} doesn't trust this workflow (npm answered ${exchange.status}: ${exchange.message}).`
        ),
    ];
    if (Option.isNone(idToken)) {
        problems.push("Trust wasn't checked: that needs a GitHub Actions job with `id-token: write`.");
    }
    const result = {
        releasing: releasing.map((state) => state.pkg.name),
        missing,
        untrusted: untrusted.map(({ name }) => name),
        checkedTrust: Option.isSome(idToken),
    } satisfies CheckResult;
    if (problems.length === 0) {
        yield* Console.log("Every package publishes through trusted publishing.");
        return result;
    }
    const message = `${problems.join("\n")}\nRun \`${options.setupCommand}\` with your npm login to set them up.`;
    if (options.allowTokenFallback) {
        yield* Console.warn(`${message}\nUntil then, these publish with NPM_TOKEN.`);
        return result;
    }
    return yield* new NpmError({ message });
});
