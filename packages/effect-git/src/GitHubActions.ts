import { Config, Effect, FileSystem, Layer, Option, Schema } from "effect";
import {
    GitBuildContext,
    GitBuildContextError,
    type HostedRepository,
    type PullRequest,
} from "./GitBuildContext.js";

// The parts of the event payload this reads. https://docs.github.com/en/webhooks/webhook-events-and-payloads
const Event = Schema.Struct({
    pull_request: Schema.optional(
        Schema.Struct({
            number: Schema.Int,
            base: Schema.Struct({ ref: Schema.String, sha: Schema.String }),
            head: Schema.Struct({ ref: Schema.String, sha: Schema.String }),
        })
    ),
    // Push events: the commit the branch pointed to before the push, all zeros for a new branch.
    before: Schema.optional(Schema.String),
});

const noCommit = /^0+$/;

const environment = Config.all({
    sha: Config.String("GITHUB_SHA"),
    repository: Config.option(Config.String("GITHUB_REPOSITORY")),
    // Set only for pull request events: the pull request's branch.
    headRef: Config.option(Config.String("GITHUB_HEAD_REF")),
    refName: Config.option(Config.String("GITHUB_REF_NAME")),
    refType: Config.option(Config.String("GITHUB_REF_TYPE")),
    eventPath: Config.option(Config.String("GITHUB_EVENT_PATH")),
});

const nonEmpty = (value: Option.Option<string>) => Option.filter(value, (text) => text.length > 0);

/**
 * Read the build context of a GitHub Actions run from its environment variables and event payload.
 * https://docs.github.com/en/actions/reference/workflows-and-actions/variables
 */
export const layer: Layer.Layer<GitBuildContext, GitBuildContextError, FileSystem.FileSystem> = Layer.effect(
    GitBuildContext,
    Effect.gen(function* () {
        const env = yield* environment.pipe(
            Effect.mapError(
                (error) =>
                    new GitBuildContextError({
                        message: `Not a GitHub Actions environment: ${error.message}`,
                    })
            )
        );
        const fs = yield* FileSystem.FileSystem;
        const event = yield* Option.match(nonEmpty(env.eventPath), {
            onNone: () => Effect.succeed(Option.none<typeof Event.Type>()),
            onSome: (path) =>
                fs.readFileString(path).pipe(
                    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Event))),
                    Effect.map(Option.some),
                    Effect.mapError(
                        (error) =>
                            new GitBuildContextError({
                                message: `Could not read the event payload at ${path}: ${error.message}`,
                            })
                    )
                ),
        });
        const pullRequestEvent = Option.flatMap(event, (event) => Option.fromNullishOr(event.pull_request));
        const pullRequest = Option.map(pullRequestEvent, (pr): PullRequest => ({
            number: pr.number,
            baseBranch: pr.base.ref,
            headBranch: pr.head.ref,
            headCommit: pr.head.sha,
        }));
        const baseCommit = Option.orElse(
            Option.map(pullRequestEvent, (pr) => pr.base.sha),
            () => Option.flatMap(event, (event) => Option.fromNullishOr(event.before))
        ).pipe(Option.filter((sha) => sha.length > 0 && !noCommit.test(sha)));
        const branch = Option.orElse(nonEmpty(env.headRef), () =>
            Option.getOrUndefined(env.refType) === "branch" ? nonEmpty(env.refName) : Option.none()
        );
        const repository = Option.flatMap(
            nonEmpty(env.repository),
            (full): Option.Option<HostedRepository> => {
                const [owner, name, ...rest] = full.split("/");
                return owner && name && rest.length === 0 ? Option.some({ owner, name }) : Option.none();
            }
        );
        return GitBuildContext.of({ commit: env.sha, branch, pullRequest, baseCommit, repository });
    })
);
