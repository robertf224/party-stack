import { Context, DateTime, Effect, Layer, Option, Predicate } from "effect";
import {
    type Commit,
    Git,
    type GitService,
    LocalRepository,
    type LocalRepositoryService,
    type LogOptions,
} from "./Git.js";
import { GitError, type GitErrorReason, Unsupported } from "./GitError.js";
import * as Reasons from "./GitError.js";
import type * as Gitoxide from "@party-stack/gitoxide";

export interface Options {
    /** A directory inside the repository. Defaults to the current working directory. */
    readonly directory?: string;
    /**
     * Search upwards from `directory` for the repository, like `git` does. Defaults to true.
     * When false, `directory` must be the work tree or `.git` directory itself.
     */
    readonly discover?: boolean;
}

const reasons: Record<Gitoxide.GitErrorClass, new (props: { message: string }) => GitErrorReason> = {
    NotFound: Reasons.NotFound,
    Conflict: Reasons.Conflict,
    Validation: Reasons.Validation,
    Unsupported: Reasons.Unsupported,
    Unauthenticated: Reasons.Unauthenticated,
    PermissionDenied: Reasons.PermissionDenied,
    Corruption: Reasons.Corruption,
    ResourceExhaustion: Reasons.ResourceExhaustion,
    Retryable: Reasons.Retryable,
    Cancelled: Reasons.Cancelled,
    Unknown: Reasons.Unknown,
};

const isFailure = (value: unknown): value is Gitoxide.GitFailure => Predicate.isTagged(value, "GitFailure");

/**
 * Run a binding call. The binding resolves git failures as values so their class survives;
 * a rejection is a bug in the binding and stays a defect.
 */
const call = <A>(
    operation: string,
    run: () => Promise<A | Gitoxide.GitFailure>
): Effect.Effect<A, GitError> =>
    Effect.flatMap(Effect.promise(run), (result) =>
        isFailure(result)
            ? Effect.fail(
                  new GitError({ operation, reason: new reasons[result.class]({ message: result.message }) })
              )
            : Effect.succeed(result)
    );

const toArray = (revisions: string | ReadonlyArray<string> | undefined): Array<string> | undefined =>
    revisions === undefined ? undefined : typeof revisions === "string" ? [revisions] : [...revisions];

const toLogOptions = (options: LogOptions): Gitoxide.LogOptions => ({
    from: toArray(options.from) ?? [],
    hide: toArray(options.hide),
    firstParent: options.firstParent,
    since: options.since === undefined ? undefined : Math.floor(DateTime.toEpochMillis(options.since) / 1000),
    limit: options.limit,
});

const fromSeconds = (seconds: number) => DateTime.makeUnsafe(seconds * 1000);

const toCommit = (commit: Gitoxide.Commit): Commit => ({
    id: commit.id,
    parents: commit.parents,
    authorTime: fromSeconds(commit.authorTime),
    committerTime: fromSeconds(commit.committerTime),
    summary: commit.summary,
});

/** Open a repository with gitoxide. */
export const make = Effect.fnUntraced(function* (options: Options = {}) {
    const binding = yield* Effect.tryPromise({
        try: () => import("@party-stack/gitoxide"),
        catch: () =>
            new GitError({
                operation: "load",
                reason: new Unsupported({
                    message:
                        "The gitoxide binding could not be loaded. Check that @party-stack/gitoxide ships a binary for this platform.",
                }),
            }),
    });
    const directory = options.directory ?? process.cwd();
    const repo = yield* call("open", () =>
        options.discover === false ? binding.open(directory) : binding.discover(directory)
    );

    const git: GitService = {
        resolve: (revision) =>
            call("resolve", () => repo.resolve(revision)).pipe(Effect.map(Option.fromNullishOr)),
        head: call("head", () => repo.head()).pipe(
            Effect.map((head) => ({
                id: Option.fromNullishOr(head.id),
                referenceName: Option.fromNullishOr(head.referenceName),
            }))
        ),
        isShallow: call("isShallow", () => repo.isShallow()),
        commit: (revision) => call("commit", () => repo.commit(revision)).pipe(Effect.map(toCommit)),
        log: (options) =>
            call("log", () => repo.log(toLogOptions(options))).pipe(
                Effect.map((commits) => commits.map(toCommit))
            ),
        countCommits: (options) => call("countCommits", () => repo.countCommits(toLogOptions(options))),
        mergeBase: (one, two) =>
            call("mergeBase", () => repo.mergeBase(one, two)).pipe(Effect.map(Option.fromNullishOr)),
        isAncestor: (ancestor, descendant) => call("isAncestor", () => repo.isAncestor(ancestor, descendant)),
        readFile: (revision, path) =>
            call("readFile", () => repo.readFile(revision, path)).pipe(
                Effect.map((buffer) =>
                    Option.fromNullishOr(buffer).pipe(Option.map((data) => new Uint8Array(data)))
                )
            ),
        changedFiles: (from, to) => call("changedFiles", () => repo.changedFiles(from, to)),
        reference: (name) =>
            call("reference", () => repo.reference(name)).pipe(
                Effect.map((reference) =>
                    Option.fromNullishOr(reference).pipe(
                        Option.map((reference) => ({
                            name: reference.name,
                            id: Option.fromNullishOr(reference.id),
                            symbolicTarget: Option.fromNullishOr(reference.symbolicTarget),
                        }))
                    )
                )
            ),
    };
    const repository: LocalRepositoryService = {
        gitDirectory: repo.gitDir,
        workTree: Option.fromNullishOr(repo.workdir),
    };
    return { git, repository };
});

/** Provide `Git` and `LocalRepository` for a repository on disk, read with gitoxide. */
export const layer = (options: Options = {}): Layer.Layer<Git | LocalRepository, GitError> =>
    Layer.effectContext(
        Effect.map(make(options), ({ git, repository }) =>
            Context.make(Git, git).pipe(Context.add(LocalRepository, repository))
        )
    );
