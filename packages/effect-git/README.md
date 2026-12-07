# Effect git

`@party-stack/effect-git` reads git history through an Effect service, `Git`. Its local
layer reads repositories on disk with gitoxide, through `@party-stack/gitoxide`.

```ts
import { Git, LocalGit } from "@party-stack/effect-git";
import { Effect } from "effect";

const program = Effect.gen(function* () {
    const git = yield* Git;
    const head = yield* git.commit("HEAD");
    const recent = yield* git.log({ from: "origin/main", firstParent: true, limit: 10 });
    return { head: head.summary, recent: recent.map((commit) => commit.summary) };
}).pipe(Effect.provide(LocalGit.layer()));
```

## The service

`Git` names commits by revision (`HEAD~2`, `origin/main`, a commit id) and offers `resolve`,
`head`, `commit`, `log`, `countCommits`, `mergeBase`, `isAncestor`, `readFile`,
`changedFiles` and `reference`. Absence that callers expect, like an unknown revision in `resolve` or a missing
file in `readFile`, is an `Option`.

Every operation could also be served without a checkout, through a hosting provider's API,
so a remote layer can provide the same service later. Anything that needs a checkout goes in
a separate service: `LocalRepository` gives the `.git` directory and work tree, and only
`LocalGit.layer` provides it.

## Build context

`GitBuildContext` describes the checkout being built: its commit, branch, pull request, base commit
(what the build's changes are measured against), and hosted repository. Code that publishes
previews or tags releases reads it instead of CI environment variables. Layers decide where it
comes from:

- `LocalBuildContext.layer` reads HEAD through `Git`. There is no pull request outside CI.
- `GitHubActions.layer` reads a GitHub Actions run's variables and event payload. It needs a
  `FileSystem`, such as `NodeServices.layer`.

`CurrentBuildContext.layer` chooses for you: the run's context in GitHub Actions, otherwise the
checkout's. Provide it where the program starts:

```ts
import { NodeServices } from "@effect/platform-node";
import { CurrentBuildContext, GitBuildContext, LocalGit } from "@party-stack/effect-git";
import { Effect, Layer, Option } from "effect";

const previewName = Effect.gen(function* () {
    const context = yield* GitBuildContext;
    return Option.match(context.pullRequest, {
        onNone: () => "local",
        onSome: (pullRequest) => `pr-${pullRequest.number}`,
    });
}).pipe(
    Effect.provide(
        CurrentBuildContext.layer.pipe(
            Layer.provideMerge(LocalGit.layer()),
            Layer.provide(NodeServices.layer)
        )
    )
);
```

## Errors

Every operation fails with one `GitError`, whose `reason` says how to recover. The reasons
follow gitoxide's error classes: `NotFound`, `Conflict`, `Validation`, `Unsupported`,
`Unauthenticated`, `PermissionDenied`, `Corruption`, `ResourceExhaustion`, `Retryable`,
`Cancelled`, and `Unknown`. This is the shape Effect's own `PlatformError` and
`HttpClientError` use.

```ts
const commit = git.commit("release").pipe(
    Effect.catchReason("GitError", "NotFound", () => git.commit("HEAD")),
    Effect.retry({ times: 3, while: (error) => error.reason._tag === "Retryable" })
);
```

`Effect.unwrapReason("GitError")` moves the reasons into the error channel, for
`Effect.catchTags`. The reason classes are exported as `GitErrorReasons`, for layers and tests
that construct them.

## Testing

`@party-stack/effect-git/testing` creates throwaway repositories with dated commits, through the
`git` command:

```ts
import * as TestRepository from "@party-stack/effect-git/testing";
import { Effect } from "effect";

const program = Effect.gen(function* () {
    const repo = yield* TestRepository.make; // removed when the scope closes
    yield* repo.commit({ message: "first", date: "2026-12-06T09:00:00Z", files: { "a.txt": "a" } });
    yield* repo.run(["switch", "--create", "topic"]);
});
```
