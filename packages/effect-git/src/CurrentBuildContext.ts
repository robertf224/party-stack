import { Config, Effect, type FileSystem, Layer } from "effect";
import { type GitBuildContext, GitBuildContextError } from "./GitBuildContext.js";
import * as GitHubActions from "./GitHubActions.js";
import * as LocalBuildContext from "./LocalBuildContext.js";
import type { Git } from "./Git.js";
import type { GitError } from "./GitError.js";

/**
 * The build context wherever the program runs: from the run in GitHub Actions (`GITHUB_ACTIONS` is
 * set), otherwise from the checkout through `Git`.
 */
type BuildContextLayer = Layer.Layer<
    GitBuildContext,
    GitBuildContextError | GitError,
    FileSystem.FileSystem | Git
>;

export const layer: BuildContextLayer = Layer.unwrap(
    Config.Boolean("GITHUB_ACTIONS").pipe(
        Config.withDefault(false),
        Effect.mapError((error) => new GitBuildContextError({ message: `GITHUB_ACTIONS: ${error.message}` })),
        Effect.map((onGitHub): BuildContextLayer =>
            onGitHub ? GitHubActions.layer : LocalBuildContext.layer
        )
    )
);
