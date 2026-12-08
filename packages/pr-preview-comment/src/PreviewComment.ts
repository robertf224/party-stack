import { tmpdir } from "node:os";
import { GitBuildContext } from "@party-stack/effect-git";
import {
    Config,
    Context,
    Effect,
    FileSystem,
    Layer,
    Option,
    Path,
    Predicate,
    Schedule,
    Schema,
} from "effect";
import * as Comment from "./Comment.js";
import { CommentError, PullRequestComments, type PullRequestRef } from "./PullRequestComments.js";

export class PreviewCommentError extends Schema.TaggedError<PreviewCommentError>()("PreviewCommentError", {
    message: Schema.String,
}) {}

/** A preview the comment lists, in the order it lists them. */
export interface Target {
    readonly id: string;
    readonly label: string;
}

/**
 * The pull request comment listing its previews. Outside a pull request, such as a push to `main`,
 * every method does nothing.
 *
 * Deploys running at once on one machine take turns through a lock, and each change reads the comment,
 * changes the state it embeds, and writes it back, so no deploy loses another's update.
 */
export class PreviewComment extends Context.Service<
    PreviewComment,
    {
        /** Begin a run: list `targets` after any already listed, each keeping its last status until it reports. */
        readonly start: (targets: ReadonlyArray<Target>) => Effect.Effect<void, PreviewCommentError>;
        /** Record what the deploy of `id` reports. */
        readonly report: (id: string, report: Comment.Report) => Effect.Effect<void, PreviewCommentError>;
        /** End a run: a preview still building didn't finish, so it failed. */
        readonly finish: Effect.Effect<void, PreviewCommentError>;
        /** Report building, run `deploy`, then report ready with its result, or failed with its error. */
        readonly track: <E, R>(
            id: string,
            deploy: Effect.Effect<Omit<Comment.Report, "status">, E, R>
        ) => Effect.Effect<void, E | PreviewCommentError, R>;
    }
>()("@party-stack/pr-preview-comment/PreviewComment") {
    static readonly layer: Layer.Layer<
        PreviewComment,
        never,
        PullRequestComments | GitBuildContext | FileSystem.FileSystem | Path.Path
    > = Layer.effect(
        PreviewComment,
        Effect.gen(function* () {
            const build = yield* GitBuildContext;
            const comments = yield* PullRequestComments;
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const ciRun = Option.getOrUndefined(yield* runUrl);
            const pullRequest = Option.flatMap(build.repository, (repository) =>
                Option.map(build.pullRequest, (pr): PullRequestRef => ({
                    owner: repository.owner,
                    name: repository.name,
                    number: pr.number,
                }))
            );
            if (Option.isNone(pullRequest)) {
                const skip = Effect.logDebug("Not a pull request; the preview comment is left alone.");
                return PreviewComment.of({
                    start: () => skip,
                    report: () => skip,
                    finish: skip,
                    track: (_, deploy) => Effect.asVoid(deploy),
                });
            }
            const pr = pullRequest.value;
            // The pull request's head commit, which people can find, rather than CI's merge commit.
            const commit = Option.match(build.pullRequest, {
                onNone: () => build.commit,
                onSome: ({ headCommit }) => headCommit,
            });
            // Deploys on one runner share its temporary directory.
            const temp = yield* Config.String("RUNNER_TEMP").pipe(Config.withDefault(tmpdir()), Effect.orDie);
            const lockPath = path.join(temp, `pr-preview-comment-${pr.owner}-${pr.name}-${pr.number}.lock`);

            // A directory is created by one process only, so it serves as a lock between deploys.
            const lock = fs.makeDirectory(lockPath).pipe(
                Effect.retry(Schedule.spaced("100 millis").pipe(Schedule.upTo({ duration: "2 minutes" }))),
                Effect.mapError(
                    () =>
                        new PreviewCommentError({
                            message: `Timed out waiting for the comment lock at ${lockPath}.`,
                        })
                )
            );
            const unlock = fs.remove(lockPath, { recursive: true }).pipe(Effect.ignore);

            // GitHub Actions says which server it runs on; github.com otherwise.
            const server = yield* Config.String("GITHUB_SERVER_URL").pipe(
                Config.withDefault("https://github.com"),
                Effect.orDie
            );
            const repositoryUrl = `${server}/${pr.owner}/${pr.name}`;

            const change = (f: (state: Comment.State) => Comment.State) =>
                Effect.acquireUseRelease(
                    lock,
                    () =>
                        Effect.gen(function* () {
                            const existing = yield* comments.find(pr, Comment.marker);
                            const state = Option.match(existing, {
                                onNone: () => Comment.empty,
                                onSome: (comment) =>
                                    Option.getOrElse(Comment.parse(comment.body), () => Comment.empty),
                            });
                            const next = f(state);
                            // Every write is from this run, so the comment's commit and CI run are this run's.
                            const body = Comment.render({ ...next, commit, repositoryUrl, runUrl: ciRun });
                            if (Option.isSome(existing)) {
                                if (existing.value.body !== body) {
                                    yield* comments.update(existing.value.id, body);
                                }
                            } else if (next.previews.length > 0) {
                                // A comment with no previews, as from finish before anything started, shows nothing.
                                yield* comments.create(pr, body);
                            }
                        }),
                    () => unlock
                ).pipe(
                    Effect.mapError((error) =>
                        error instanceof CommentError
                            ? new PreviewCommentError({ message: error.message })
                            : error
                    )
                );

            const report = (id: string, update: Comment.Report) =>
                change((state) => Comment.report(state, id, commit, update));

            return PreviewComment.of({
                start: (targets) => change((state) => Comment.start(state, targets)),
                report,
                finish: change(Comment.finish),
                track: (id, deploy) =>
                    report(id, { status: "building" }).pipe(
                        Effect.andThen(deploy),
                        Effect.tapError((error) =>
                            report(id, { status: "failed", error: errorMessage(error) }).pipe(Effect.ignore)
                        ),
                        Effect.flatMap((result) => report(id, { ...result, status: "ready" }))
                    ),
            });
        })
    );
}

/** The CI run doing this, in GitHub Actions. */
const runUrl = Effect.gen(function* () {
    const server = yield* Config.option(Config.String("GITHUB_SERVER_URL"));
    const repository = yield* Config.option(Config.String("GITHUB_REPOSITORY"));
    const run = yield* Config.option(Config.String("GITHUB_RUN_ID"));
    return Option.all([server, repository, run]).pipe(
        Option.map(([server, repository, run]) => `${server}/${repository}/actions/runs/${run}`)
    );
}).pipe(Effect.orDie);

const errorMessage = (error: unknown): string =>
    Predicate.hasProperty(error, "message") && Predicate.isString(error.message)
        ? error.message
        : String(error);
