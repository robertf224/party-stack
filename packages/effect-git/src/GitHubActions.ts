import { Config, Effect, FileSystem, Layer, Option, Schema } from "effect";
import {
    GitBuildContext,
    GitBuildContextError,
    type HostedRepository,
    type PullRequest,
} from "./GitBuildContext.js";

// The parts of the event payload this reads. https://docs.github.com/en/webhooks/webhook-events-and-payloads
const PullRequestEvent = Schema.Struct({
    pull_request: Schema.optional(
        Schema.Struct({
            number: Schema.Int,
            base: Schema.Struct({ ref: Schema.String }),
            head: Schema.Struct({ ref: Schema.String }),
        })
    ),
});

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
        const pullRequest = yield* Option.match(nonEmpty(env.eventPath), {
            onNone: () => Effect.succeed(Option.none<PullRequest>()),
            onSome: (path) =>
                fs.readFileString(path).pipe(
                    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(PullRequestEvent))),
                    Effect.map((event) =>
                        Option.map(Option.fromNullishOr(event.pull_request), (pr) => ({
                            number: pr.number,
                            baseBranch: pr.base.ref,
                            headBranch: pr.head.ref,
                        }))
                    ),
                    Effect.mapError(
                        (error) =>
                            new GitBuildContextError({
                                message: `Could not read the event payload at ${path}: ${error.message}`,
                            })
                    )
                ),
        });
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
        return GitBuildContext.of({ commit: env.sha, branch, pullRequest, repository });
    })
);
