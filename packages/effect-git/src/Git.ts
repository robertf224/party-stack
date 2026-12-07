import { Context, type DateTime, type Effect, type Option } from "effect";
import type { GitError } from "./GitError.js";

export interface Commit {
    readonly id: string;
    readonly parents: ReadonlyArray<string>;
    readonly authorTime: DateTime.Utc;
    readonly committerTime: DateTime.Utc;
    /** The first line of the message. */
    readonly summary: string;
}

export interface Head {
    /** The commit HEAD points at. None on an unborn branch. */
    readonly id: Option.Option<string>;
    /** The branch HEAD refers to, such as `refs/heads/main`. None when detached. */
    readonly referenceName: Option.Option<string>;
}

export interface Reference {
    /** The full name, such as `refs/remotes/origin/HEAD`. */
    readonly name: string;
    /** The object it points to after following symbolic references. */
    readonly id: Option.Option<string>;
    /** The reference it points to, when it is symbolic. */
    readonly symbolicTarget: Option.Option<string>;
}

export interface LogOptions {
    /** Revisions to start from. */
    readonly from: string | ReadonlyArray<string>;
    /** Revisions whose ancestors are left out, like `^rev`. */
    readonly hide?: string | ReadonlyArray<string>;
    /** Follow only the first parent of merge commits. */
    readonly firstParent?: boolean;
    /** Stop at commits older than this, by committer time. */
    readonly since?: DateTime.DateTime;
    readonly limit?: number;
}

/**
 * Reads a repository's history. Every operation names commits by revision (`HEAD~2`,
 * `origin/main`, a commit id) and could be served without a checkout, such as through a
 * hosting provider's API. Operations that need a local checkout belong in other services,
 * like `LocalRepository`.
 */
export interface GitService {
    /** The object a revision names, or None when it names nothing. Malformed revisions fail. */
    readonly resolve: (revision: string) => Effect.Effect<Option.Option<string>, GitError>;
    readonly head: Effect.Effect<Head, GitError>;
    /**
     * Whether history is truncated, as in a shallow clone. Walks then stop at commits whose parents
     * are missing, so counts and ancestry checks only see part of the history.
     */
    readonly isShallow: Effect.Effect<boolean, GitError>;
    /** The commit a revision resolves to, peeling tags. Fails with NotFound when there is none. */
    readonly commit: (revision: string) => Effect.Effect<Commit, GitError>;
    /**
     * Commits reachable from `from`: newest first by committer time, or in chain order when
     * following first parents.
     */
    readonly log: (options: LogOptions) => Effect.Effect<ReadonlyArray<Commit>, GitError>;
    /** How many commits `log` would return, without loading them. */
    readonly countCommits: (options: LogOptions) => Effect.Effect<number, GitError>;
    /** The best common ancestor of two revisions. None when their histories are unrelated. */
    readonly mergeBase: (one: string, two: string) => Effect.Effect<Option.Option<string>, GitError>;
    /** Whether `ancestor` is reachable from `descendant`. A commit is its own ancestor. */
    readonly isAncestor: (ancestor: string, descendant: string) => Effect.Effect<boolean, GitError>;
    /** The file at `path` in a revision's tree. None when there is no file. */
    readonly readFile: (revision: string, path: string) => Effect.Effect<Option.Option<Uint8Array>, GitError>;
    /**
     * Paths whose entries differ between two revisions' trees, relative to the repository root and
     * sorted: added, deleted or modified files, symlinks and submodules. A rename lists both paths.
     * Compares the trees directly, like `git diff --name-only from to`, not from a merge base.
     */
    readonly changedFiles: (from: string, to: string) => Effect.Effect<ReadonlyArray<string>, GitError>;
    /** A reference by full or short name. None when it does not exist. */
    readonly reference: (name: string) => Effect.Effect<Option.Option<Reference>, GitError>;
}

export class Git extends Context.Service<Git, GitService>()("@party-stack/effect-git/Git") {}

/** Where a local repository lives. Only layers backed by a checkout provide it. */
export interface LocalRepositoryService {
    /** The `.git` directory. */
    readonly gitDirectory: string;
    /** The checkout's root. None for a bare repository. */
    readonly workTree: Option.Option<string>;
}

export class LocalRepository extends Context.Service<LocalRepository, LocalRepositoryService>()(
    "@party-stack/effect-git/LocalRepository"
) {}
