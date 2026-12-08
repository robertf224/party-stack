import { Context, type Option, Schema } from "effect";

export interface PullRequest {
    readonly number: number;
    /** The branch it merges into, such as `main`. */
    readonly baseBranch: string;
    /** The branch it merges from. */
    readonly headBranch: string;
    /**
     * The latest commit on that branch. In CI the build's own commit is often a merge commit that only
     * exists for the run, so show this one to people.
     */
    readonly headCommit: string;
}

export interface HostedRepository {
    readonly owner: string;
    readonly name: string;
}

/**
 * The checkout being built: which commit, from which branch, and for which pull request. Layers
 * decide where that comes from, such as `LocalBuildContext.layer` from the repository and
 * `GitHubActions.layer` from a GitHub Actions run, so code that reads it never checks which CI it
 * runs on.
 */
export interface GitBuildContextService {
    /** The commit being built. For a pull request in CI, this is often a merge commit. */
    readonly commit: string;
    /** The branch being built, without `refs/heads/`. None for a detached checkout. */
    readonly branch: Option.Option<string>;
    readonly pullRequest: Option.Option<PullRequest>;
    /**
     * The commit this build's changes are measured against: a pull request's base commit, or the
     * commit a push replaced. None when there is none, as for a new branch or a local build.
     */
    readonly baseCommit: Option.Option<string>;
    /** Where the repository is hosted, when known. */
    readonly repository: Option.Option<HostedRepository>;
}

export class GitBuildContext extends Context.Service<GitBuildContext, GitBuildContextService>()(
    "@party-stack/effect-git/GitBuildContext"
) {}

/** The build context could not be read, such as a malformed CI event payload. */
export class GitBuildContextError extends Schema.TaggedError<GitBuildContextError>()("GitBuildContextError", {
    message: Schema.String,
}) {}
