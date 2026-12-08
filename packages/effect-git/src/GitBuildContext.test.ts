import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { ConfigProvider, Effect, Layer, Option } from "effect";
import * as TestRepository from "./testing/index.js";
import { CurrentBuildContext, GitBuildContext, GitHubActions, LocalBuildContext, LocalGit } from "./index.js";

const readContext = GitBuildContext.useSync((context) => context);

const gitHubActions = (env: Record<string, string>, event?: unknown) => {
    const eventPath = join(mkdtempSync(join(tmpdir(), "github-event-")), "event.json");
    if (event !== undefined)
        writeFileSync(eventPath, typeof event === "string" ? event : JSON.stringify(event));
    return GitHubActions.layer.pipe(
        Layer.provide(NodeServices.layer),
        Layer.provide(
            ConfigProvider.layer(
                ConfigProvider.fromEnv({
                    env: { ...(event === undefined ? {} : { GITHUB_EVENT_PATH: eventPath }), ...env },
                })
            )
        )
    );
};

describe("LocalBuildContext", () => {
    it.effect("reads HEAD's commit and branch", () =>
        Effect.gen(function* () {
            const repo = yield* TestRepository.make;
            const id = yield* repo.commit({ message: "a", date: "2026-12-06T09:00:00Z" });
            const local = LocalBuildContext.layer.pipe(
                Layer.provide(LocalGit.layer({ directory: repo.directory }))
            );
            assert.deepStrictEqual(yield* Effect.provide(readContext, local), {
                commit: id,
                branch: Option.some("main"),
                pullRequest: Option.none(),
                baseCommit: Option.none(),
                repository: Option.none(),
            });
            yield* repo.run(["switch", "--quiet", "--detach"]);
            assert.deepStrictEqual((yield* Effect.provide(readContext, local)).branch, Option.none());
        })
    );

    it.effect("fails with NotFound before the first commit", () =>
        Effect.gen(function* () {
            const repo = yield* TestRepository.make;
            const local = LocalBuildContext.layer.pipe(
                Layer.provide(LocalGit.layer({ directory: repo.directory }))
            );
            const error = yield* Effect.flip(Effect.provide(readContext, local));
            assert.isTrue(error._tag === "GitError" && error.reason._tag === "NotFound");
        })
    );
});

describe("GitHubActions", () => {
    const run = { GITHUB_SHA: "abc123", GITHUB_REPOSITORY: "acme/widgets" };

    it.effect("reads a push to a branch, measured against the commit it replaced", () =>
        Effect.gen(function* () {
            const context = yield* Effect.provide(
                readContext,
                gitHubActions(
                    { ...run, GITHUB_REF_NAME: "main", GITHUB_REF_TYPE: "branch" },
                    { ref: "refs/heads/main", before: "def456" }
                )
            );
            assert.deepStrictEqual(context, {
                commit: "abc123",
                branch: Option.some("main"),
                pullRequest: Option.none(),
                baseCommit: Option.some("def456"),
                repository: Option.some({ owner: "acme", name: "widgets" }),
            });
        })
    );

    it.effect("has no base commit for a new branch or an event without one", () =>
        Effect.gen(function* () {
            const branch = { ...run, GITHUB_REF_NAME: "topic", GITHUB_REF_TYPE: "branch" };
            const created = yield* Effect.provide(
                readContext,
                gitHubActions(branch, { ref: "refs/heads/topic", before: "0".repeat(40) })
            );
            assert.deepStrictEqual(created.baseCommit, Option.none());
            const dispatched = yield* Effect.provide(readContext, gitHubActions(branch, { inputs: {} }));
            assert.deepStrictEqual(dispatched.baseCommit, Option.none());
            const withoutPayload = yield* Effect.provide(readContext, gitHubActions(branch));
            assert.deepStrictEqual(withoutPayload.baseCommit, Option.none());
        })
    );

    it.effect("reads a pull request's number and branches from the event payload", () =>
        Effect.gen(function* () {
            const context = yield* Effect.provide(
                readContext,
                gitHubActions(
                    {
                        ...run,
                        GITHUB_HEAD_REF: "topic",
                        GITHUB_REF_NAME: "12/merge",
                        GITHUB_REF_TYPE: "branch",
                    },
                    {
                        pull_request: {
                            number: 12,
                            base: { ref: "main", sha: "base789" },
                            head: { ref: "topic", sha: "head456" },
                        },
                        before: "ignored",
                    }
                )
            );
            assert.deepStrictEqual(context.branch, Option.some("topic"));
            assert.deepStrictEqual(
                context.pullRequest,
                Option.some({ number: 12, baseBranch: "main", headBranch: "topic", headCommit: "head456" })
            );
            // A pull request is measured against its base, even when the payload has a `before`.
            assert.deepStrictEqual(context.baseCommit, Option.some("base789"));
        })
    );

    it.effect("has no branch for a tag", () =>
        Effect.gen(function* () {
            const context = yield* Effect.provide(
                readContext,
                gitHubActions({
                    ...run,
                    GITHUB_HEAD_REF: "",
                    GITHUB_REF_NAME: "v1.0.0",
                    GITHUB_REF_TYPE: "tag",
                })
            );
            assert.deepStrictEqual(context.branch, Option.none());
            assert.deepStrictEqual(context.pullRequest, Option.none());
        })
    );

    it.effect("fails outside GitHub Actions or with a malformed payload", () =>
        Effect.gen(function* () {
            const missing = yield* Effect.flip(Effect.provide(readContext, gitHubActions({})));
            assert.strictEqual(missing._tag, "GitBuildContextError");
            const malformed = yield* Effect.flip(
                Effect.provide(readContext, gitHubActions(run, "{not json"))
            );
            assert.strictEqual(malformed._tag, "GitBuildContextError");
            assert.match(malformed.message, /event payload/);
        })
    );
});

describe("CurrentBuildContext", () => {
    it.effect("reads the run in GitHub Actions and the checkout elsewhere", () =>
        Effect.gen(function* () {
            const repo = yield* TestRepository.make;
            const id = yield* repo.commit({ message: "a", date: "2026-12-06T09:00:00Z" });
            const current = (env: Record<string, string>) =>
                CurrentBuildContext.layer.pipe(
                    Layer.provideMerge(LocalGit.layer({ directory: repo.directory })),
                    Layer.provide(NodeServices.layer),
                    Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })))
                );
            const local = yield* Effect.provide(readContext, current({}));
            assert.strictEqual(local.commit, id);
            const onGitHub = yield* Effect.provide(
                readContext,
                current({
                    GITHUB_ACTIONS: "true",
                    GITHUB_SHA: "abc123",
                    GITHUB_REF_NAME: "main",
                    GITHUB_REF_TYPE: "branch",
                })
            );
            assert.strictEqual(onGitHub.commit, "abc123");
        })
    );
});
