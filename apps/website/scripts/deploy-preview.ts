/**
 * Deploy the site as a Workers Preview named after its pull request, and show its link in the pull
 * request's preview comment. The Preview keeps its URL across the pull request's commits.
 *
 *     vp run @party-stack/website#deploy-preview
 */
import { NodeHttpClient, NodeRuntime, NodeServices } from "@effect/platform-node";
import { CurrentBuildContext, GitBuildContext, LocalGit } from "@party-stack/effect-git";
import { PreviewComment, PullRequestComments } from "@party-stack/pr-preview-comment";
import { Effect, Layer, Option, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

export class PreviewError extends Schema.TaggedError<PreviewError>()("PreviewError", {
    message: Schema.String,
}) {}

/** What `cf previews deploy` prints. */
const Deployed = Schema.fromJsonString(Schema.Struct({ preview_urls: Schema.Array(Schema.String) }));

/** Build the site for a Preview and deploy it as `name`, returning the Preview's URL. */
export const deploy = Effect.fnUntraced(function* (name: string) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    // cf builds the site in preview mode, logging to stderr, then prints the deploy as JSON.
    const [output, exitCode] = yield* Effect.scoped(
        Effect.gen(function* () {
            const handle = yield* spawner.spawn(
                ChildProcess.make("cf", ["previews", "deploy", "--preview-name", name], { stderr: "inherit" })
            );
            return yield* Effect.all([Stream.mkString(Stream.decodeText(handle.stdout)), handle.exitCode], {
                concurrency: 2,
            });
        })
    ).pipe(Effect.mapError((error) => new PreviewError({ message: `cf previews deploy: ${error.message}` })));
    if (exitCode !== ChildProcessSpawner.ExitCode(0)) {
        return yield* new PreviewError({ message: `cf previews deploy exited with code ${exitCode}.` });
    }
    const { preview_urls } = yield* Schema.decodeUnknownEffect(Deployed)(output.trim()).pipe(
        Effect.mapError(
            () => new PreviewError({ message: `cf previews deploy printed no preview URL:\n${output}` })
        )
    );
    const url = preview_urls[0];
    if (!url) {
        return yield* new PreviewError({
            message: "cf previews deploy returned no preview URL. Does cloudflare.config.ts set previewUrls?",
        });
    }
    return url;
});

const program = Effect.gen(function* () {
    const build = yield* GitBuildContext;
    if (Option.isNone(build.pullRequest)) {
        return yield* Effect.log("Not a pull request, so there's no preview to deploy.");
    }
    // CI's start-preview-comment task already listed the site, so this only tracks its deploy.
    yield* (yield* PreviewComment).track(
        "@party-stack/website",
        deploy(`pr-${build.pullRequest.value.number}`).pipe(Effect.map((url) => ({ url })))
    );
});

if (import.meta.main) {
    program.pipe(
        Effect.provide(
            PreviewComment.layer.pipe(
                Layer.provide(PullRequestComments.layerGitHub),
                Layer.provideMerge(CurrentBuildContext.layer.pipe(Layer.provide(LocalGit.layer()))),
                Layer.provideMerge(Layer.merge(NodeServices.layer, NodeHttpClient.layerUndici))
            )
        ),
        NodeRuntime.runMain
    );
}
