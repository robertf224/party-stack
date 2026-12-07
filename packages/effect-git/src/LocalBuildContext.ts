import { Effect, Layer, Option } from "effect";
import { Git } from "./Git.js";
import { GitBuildContext } from "./GitBuildContext.js";
import { GitError, NotFound } from "./GitError.js";

/**
 * Read the build context from the repository through `Git`: HEAD's commit and branch. There is
 * no pull request, base commit or hosted repository outside CI.
 */
export const layer: Layer.Layer<GitBuildContext, GitError, Git> = Layer.effect(
    GitBuildContext,
    Effect.gen(function* () {
        const git = yield* Git;
        const head = yield* git.head;
        const commit = yield* Option.match(head.id, {
            onNone: () =>
                Effect.fail(
                    new GitError({
                        operation: "head",
                        reason: new NotFound({ message: "HEAD has no commits yet" }),
                    })
                ),
            onSome: Effect.succeed,
        });
        return GitBuildContext.of({
            commit,
            branch: Option.flatMap(head.referenceName, (name) =>
                name.startsWith("refs/heads/") ? Option.some(name.slice("refs/heads/".length)) : Option.none()
            ),
            pullRequest: Option.none(),
            baseCommit: Option.none(),
            repository: Option.none(),
        });
    })
);
