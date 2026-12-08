#!/usr/bin/env node
/**
 * npm-trusted-publishing: set up and check npm trusted publishing for a pnpm workspace's packages.
 * `setup` runs on a maintainer's machine, with their npm login; `check` runs in the publishing job.
 */
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect, Layer } from "effect";
import { Command, Flag } from "effect/cli";
import { FetchHttpClient } from "effect/http";
import { check } from "./Check.js";
import { NpmCli } from "./NpmCli.js";
import { publishedPackages, workspaceManifests } from "./Packages.js";
import { GitHubOidc, NpmRegistry } from "./Registry.js";
import { setup } from "./Setup.js";

const packages = Effect.map(workspaceManifests, (manifests) =>
    publishedPackages(manifests).sort((a, b) => a.name.localeCompare(b.name))
);

const setupCommand = Command.make(
    "setup",
    {
        repository: Flag.String("repository").pipe(
            Flag.withDescription("The GitHub repository that publishes, as owner/name")
        ),
        workflow: Flag.String("workflow").pipe(
            Flag.withDescription("The file name of the workflow that publishes, such as publish.yml")
        ),
        dryRun: Flag.Boolean("dry-run").pipe(
            Flag.withDescription("Print what would change without changing anything"),
            Flag.withDefault(false)
        ),
    },
    Effect.fnUntraced(function* ({ repository, workflow, dryRun }) {
        yield* setup({ publisher: { repository, workflow }, packages: yield* packages, dryRun });
    })
).pipe(
    Command.withDescription(
        "Reserve every public package's name on npm and give it a GitHub Actions trusted publisher, with your npm login"
    )
);

const checkCommand = Command.make(
    "check",
    {
        allowTokenFallback: Flag.Boolean("allow-token-fallback").pipe(
            Flag.withDescription(
                "Warn instead of failing, while NPM_TOKEN still publishes what isn't set up"
            ),
            Flag.withDefault(false)
        ),
        setupCommand: Flag.String("setup-command").pipe(
            Flag.withDescription("The command to suggest for fixing what the check finds"),
            Flag.withDefault("npm-trusted-publishing setup")
        ),
    },
    Effect.fnUntraced(function* ({ allowTokenFallback, setupCommand }) {
        yield* check({ packages: yield* packages, allowTokenFallback, setupCommand });
    })
).pipe(
    Command.withDescription(
        "Check that npm will accept each package with a version to publish through this job's trusted publishing"
    )
);

const services = Layer.mergeAll(NpmCli.layer, NpmRegistry.layer, GitHubOidc.layer).pipe(
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer))
);

Command.make("npm-trusted-publishing").pipe(
    Command.withDescription("Set up and check npm trusted publishing for a pnpm workspace's packages"),
    Command.withSubcommands([setupCommand, checkCommand]),
    Command.run({ version: "0.1.0" }),
    Effect.provide(services),
    NodeRuntime.runMain
);
