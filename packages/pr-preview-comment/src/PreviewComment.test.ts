import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { GitBuildContext } from "@party-stack/effect-git";
import { ConfigProvider, Effect, Layer, Option } from "effect";
import * as Comment from "./Comment.js";
import { PreviewComment } from "./PreviewComment.js";
import { PullRequestComments } from "./PullRequestComments.js";

const pr = { owner: "acme", name: "app", number: 7 };

const build = (pullRequest: boolean) =>
    Layer.succeed(GitBuildContext, {
        commit: "abc1234def",
        branch: Option.some("feature"),
        pullRequest: pullRequest
            ? Option.some({
                  number: pr.number,
                  baseBranch: "main",
                  headBranch: "feature",
                  headCommit: "head5678",
              })
            : Option.none(),
        baseCommit: Option.none(),
        repository: Option.some({ owner: pr.owner, name: pr.name }),
    });

/** PreviewComment over in-memory comments, keeping the comments service for inspection. */
const services = (options: { readonly pullRequest?: boolean } = {}) =>
    Layer.provideMerge(
        PreviewComment.layer,
        Layer.mergeAll(
            PullRequestComments.layerMemory,
            build(options.pullRequest ?? true),
            NodeServices.layer
        )
    ).pipe(
        Layer.provide(
            ConfigProvider.layer(
                ConfigProvider.fromUnknown({
                    GITHUB_SERVER_URL: "https://github.example",
                    GITHUB_REPOSITORY: "acme/app",
                    GITHUB_RUN_ID: "42",
                })
            )
        )
    );

const state = Effect.gen(function* () {
    const comment = yield* (yield* PullRequestComments).find(pr, Comment.marker);
    return Option.flatMap(comment, ({ body }) => Comment.parse(body)).pipe(Option.getOrThrow);
});

const summary = (previews: ReadonlyArray<Comment.Preview>) =>
    previews.map(({ id, status, url, error }) => ({ id, status, url, error }));

describe("PreviewComment", () => {
    it.effect("writes one comment and updates it as deploys report", () =>
        Effect.gen(function* () {
            const comment = yield* PreviewComment;
            yield* comment.start([
                { id: "studio", label: "Studio" },
                { id: "gateway", label: "Gateway" },
            ]);
            yield* comment.report({ status: "ready", url: "https://studio.example" }, { id: "studio" });
            const { previews } = yield* state;
            assert.deepStrictEqual(summary(previews), [
                { id: "studio", status: "ready", url: "https://studio.example", error: undefined },
                { id: "gateway", status: "pending", url: undefined, error: undefined },
            ]);
            const written = yield* state;
            assert.strictEqual(written.runUrl, "https://github.example/acme/app/actions/runs/42");
            assert.strictEqual(written.commit, "head5678");
            // The pull request's head commit, not the merge commit CI builds.
            assert.strictEqual(previews[0]?.commit, "head5678");
        }).pipe(Effect.provide(services()))
    );

    // The lock retries on a real schedule, so this runs on the real clock.
    it.live("loses no report when deploys report at once", () =>
        Effect.gen(function* () {
            const comment = yield* PreviewComment;
            const ids = Array.from({ length: 12 }, (_, i) => `app${i}`);
            yield* comment.start(ids.map((id) => ({ id, label: id })));
            yield* Effect.forEach(
                ids,
                (id) => comment.report({ status: "ready", url: `https://${id}.example` }, { id }),
                { concurrency: "unbounded" }
            );
            const { previews } = yield* state;
            assert.lengthOf(
                previews.filter(({ status }) => status === "ready"),
                ids.length
            );
        }).pipe(Effect.provide(services()))
    );

    it.effect("tracks a deploy from building to ready, and to failed when it fails", () =>
        Effect.gen(function* () {
            const comment = yield* PreviewComment;
            yield* comment.start([
                { id: "studio", label: "Studio" },
                { id: "gateway", label: "Gateway" },
            ]);
            yield* comment.track(Effect.succeed({ url: "https://studio.example" }), { id: "studio" });
            const failed = yield* comment
                .track(Effect.fail({ message: "upload refused" }), { id: "gateway" })
                .pipe(Effect.flip);
            assert.deepStrictEqual(failed, { message: "upload refused" });
            const { previews } = yield* state;
            assert.deepStrictEqual(summary(previews), [
                { id: "studio", status: "ready", url: "https://studio.example", error: undefined },
                { id: "gateway", status: "failed", url: undefined, error: "upload refused" },
            ]);
        }).pipe(Effect.provide(services()))
    );

    it.effect("fails deploys that never finished when the run ends", () =>
        Effect.gen(function* () {
            const comment = yield* PreviewComment;
            yield* comment.start([{ id: "studio", label: "Studio" }]);
            yield* comment.report({ status: "building" }, { id: "studio" });
            yield* comment.finish;
            const { previews } = yield* state;
            assert.strictEqual(previews[0]?.status, "failed");
            assert.strictEqual(previews[0]?.error, "The deploy didn't finish.");
        }).pipe(Effect.provide(services()))
    );

    it.effect("reports for the working directory's package when no id is given", () =>
        Effect.gen(function* () {
            const comment = yield* PreviewComment;
            yield* comment.track(Effect.succeed({ url: "https://self.example" }));
            const { previews } = yield* state;
            // Tests run in this package's directory, and it has no displayName.
            assert.deepStrictEqual(
                previews.map(({ id, label, status }) => ({ id, label, status })),
                [{ id: "@party-stack/pr-preview-comment", label: "pr-preview-comment", status: "ready" }]
            );
        }).pipe(Effect.provide(services()))
    );

    it.effect("doesn't post a comment when a run finishes before anything started", () =>
        Effect.gen(function* () {
            yield* (yield* PreviewComment).finish;
            assert.isTrue(Option.isNone(yield* (yield* PullRequestComments).find(pr, Comment.marker)));
        }).pipe(Effect.provide(services()))
    );

    it.effect("leaves comments alone outside a pull request, but still runs the deploy", () =>
        Effect.gen(function* () {
            const comment = yield* PreviewComment;
            yield* comment.start([{ id: "studio", label: "Studio" }]);
            let ran = false;
            yield* comment.track(
                Effect.sync(() => {
                    ran = true;
                    return { url: "https://studio.example" };
                }),
                { id: "studio" }
            );
            assert.isTrue(ran);
            assert.isTrue(Option.isNone(yield* (yield* PullRequestComments).find(pr, Comment.marker)));
        }).pipe(Effect.provide(services({ pullRequest: false })))
    );
});
