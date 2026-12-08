import { Console, Effect, Option, SemVer } from "effect";
import { NpmError } from "./Errors.js";
import { type GitHubPublisher, NpmCli, type TrustConfig } from "./NpmCli.js";
import { NpmRegistry, type TrustedRelease } from "./Registry.js";
import type { Package } from "./Packages.js";

/** `npm trust` arrived in npm 11.15.0. */
export const MINIMUM_NPM = SemVer.make({ major: 11, minor: 15, patch: 0 });

/** Whether a trusted publisher is the one `publisher` needs. */
export const matches = (config: TrustConfig, publisher: GitHubPublisher) =>
    (config.type === undefined || config.type === "github") &&
    config.repository?.toLowerCase() === publisher.repository.toLowerCase() &&
    config.file?.split("/").pop() === publisher.workflow &&
    config.environment === undefined;

/** Whether a release came through trusted publishing from `publisher`. */
export const releasedBy = (release: TrustedRelease, publisher: GitHubPublisher) =>
    release.repository.toLowerCase() === publisher.repository.toLowerCase() &&
    release.workflow === publisher.workflow;

const describe = (config: TrustConfig) =>
    [config.type, config.repository, config.file, config.environment && `environment ${config.environment}`]
        .filter(Boolean)
        .join(", ");

export interface SetupOptions {
    readonly publisher: GitHubPublisher;
    readonly packages: ReadonlyArray<Package>;
    readonly dryRun: boolean;
    /** The pause between changes to trusted publishers, which npm rate-limits. */
    readonly pause?: Effect.Effect<void>;
}

export interface SetupResult {
    readonly placeholders: ReadonlyArray<string>;
    readonly trusted: ReadonlyArray<string>;
    readonly alreadyTrusted: ReadonlyArray<string>;
    /** Packages that now only accept trusted publishing, or a person with 2FA. */
    readonly tokensDisallowed: ReadonlyArray<string>;
    readonly conflicts: ReadonlyArray<string>;
}

/**
 * Gives every package a trusted publisher for `publisher`, first publishing a placeholder version
 * of any package npm doesn't have yet, since npm only trusts publishers of existing packages. A
 * package it gives a trusted publisher also stops accepting tokens, so only trusted publishing or a
 * person with 2FA can publish it. Each such change needs its own 2FA approval, and npm can't report
 * the setting, so packages that were already trusted keep theirs. Leaves a package alone when it
 * already has a different trusted publisher, and reports it.
 */
export const setup = Effect.fnUntraced(function* (options: SetupOptions) {
    const npm = yield* NpmCli;
    const registry = yield* NpmRegistry;
    const pause = options.pause ?? Effect.sleep("2 seconds");
    const { publisher, dryRun } = options;
    const would = dryRun ? "Would " : "";

    const version = yield* npm.version;
    const parsed = SemVer.parse(version);
    if (parsed._tag === "Failure" || SemVer.isLessThan(parsed.success, MINIMUM_NPM)) {
        return yield* new NpmError({
            message: `npm ${version} has no \`npm trust\`. Install npm ${SemVer.format(MINIMUM_NPM)} or later: npm install -g npm@latest`,
        });
    }
    const user = yield* npm.whoami;
    if (Option.isNone(user)) return yield* new NpmError({ message: "Log in to npm first: npm login" });
    yield* Console.log(
        `Setting up trusted publishing from ${publisher.repository}'s ${publisher.workflow} as ${user.value}`
    );

    /** Reads trust, asking the user to authenticate in the terminal once if npm needs a one-time password. */
    const trustList = (name: string) =>
        npm.trustList(name).pipe(
            Effect.catchTag("NeedsOtp", () =>
                Console.log(
                    `npm needs your 2FA. Approving with "skip 2FA for 5 minutes" lets the rest run without asking again.`
                ).pipe(
                    Effect.andThen(npm.authenticate(name)),
                    Effect.andThen(Effect.suspend(() => npm.trustList(name))),
                    Effect.catchTag("NeedsOtp", (error) =>
                        Effect.fail(new NpmError({ message: error.message }))
                    )
                )
            )
        );

    const placeholders: Array<string> = [];
    const trusted: Array<string> = [];
    const alreadyTrusted: Array<string> = [];
    const tokensDisallowed: Array<string> = [];
    const conflicts: Array<string> = [];

    for (const pkg of options.packages) {
        const exists = Option.isSome(yield* registry.versions(pkg.name));
        // A package whose latest release came from this workflow through trusted publishing already
        // trusts it. Its public provenance says so without `npm trust list`, which needs 2FA, so a
        // run asks only about new packages.
        if (
            exists &&
            Option.exists(yield* registry.trustedRelease(pkg.name), (release) =>
                releasedBy(release, publisher)
            )
        ) {
            alreadyTrusted.push(pkg.name);
            continue;
        }
        if (!exists) {
            yield* Console.log(`${pkg.name}: ${would}publish placeholder so npm can trust a publisher`);
            if (!dryRun) yield* npm.publishPlaceholder(pkg, publisher);
            placeholders.push(pkg.name);
        }
        const configs = !exists && dryRun ? [] : yield* trustList(pkg.name);
        if (configs.some((config) => matches(config, publisher))) {
            alreadyTrusted.push(pkg.name);
            continue;
        }
        if (configs.length > 0) {
            const existing = configs.map(describe).join("; ");
            conflicts.push(
                `${pkg.name} trusts ${existing}. Replace it with \`npm trust revoke --id <id> ${pkg.name}\`.`
            );
            continue;
        }
        yield* Console.log(`${pkg.name}: ${would}add trusted publisher and disallow publishing with tokens`);
        if (!dryRun) {
            yield* npm.trustGitHub(pkg.name, publisher);
            yield* pause;
            // Only once trusted publishing can publish it.
            yield* npm.disallowTokens(pkg.name);
        }
        trusted.push(pkg.name);
        tokensDisallowed.push(pkg.name);
    }

    yield* Console.log(
        `${alreadyTrusted.length} already trusted, ${trusted.length} ${dryRun ? "to trust" : "trusted"}, ` +
            `${placeholders.length} ${dryRun ? "to reserve" : "reserved"} with a placeholder, ` +
            `${tokensDisallowed.length} ${dryRun ? "to disallow" : "disallowing"} publishing with tokens.`
    );
    if (conflicts.length > 0) {
        return yield* new NpmError({
            message: `Some packages already trust a different publisher:\n${conflicts.join("\n")}`,
        });
    }
    return { placeholders, trusted, alreadyTrusted, tokensDisallowed, conflicts } satisfies SetupResult;
});
