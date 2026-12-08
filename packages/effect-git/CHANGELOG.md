# @party-stack/effect-git

## 0.4.0

### Minor Changes

- 03bce83: `PullRequest` has `headCommit`, the latest commit on the pull request's branch. In CI a pull request's build commit is usually a merge commit that only exists for the run, so this is the one to show people.

## 0.3.1

### Patch Changes

- 125cee3: Declare `sideEffects` in package.json, so bundlers can drop the modules an app imports but doesn't use. `@party-stack/design-system` lists its CSS.
- Updated dependencies [125cee3]
    - @party-stack/gitoxide@0.2.1

## 0.3.0

### Minor Changes

- 1785c28: effect-git's `CurrentBuildContext.layer` provides the build context from the run in GitHub Actions and from the checkout elsewhere, so programs no longer choose between `GitHubActions.layer` and `LocalBuildContext.layer` themselves.

    Scripts get their own TypeScript program in every package: `app/tsconfig.json` no longer includes `scripts/`, so an app with TypeScript scripts adds a `scripts/tsconfig.json` that extends `@party-stack/build-config/scripts/tsconfig.json`, as libraries already do. Scripts are Node programs run with `vpx`, apart from the app's browser and server code. Both presets find tests under `scripts/` as well as `src/`.

### Patch Changes

- @party-stack/gitoxide@0.2.0

## 0.2.0

### Minor Changes

- e875e13: `Git.changedFiles(from, to)` lists the paths whose entries differ between two revisions' trees, through a gitoxide tree diff. `GitBuildContext` gains `baseCommit`: in GitHub Actions, a pull request's base commit or the commit a push replaced; none for a new branch or a local build. Code that builds a `GitBuildContextService` by hand needs to set it.

### Patch Changes

- Updated dependencies [e875e13]
    - @party-stack/gitoxide@0.2.0

## 0.1.1

### Patch Changes

- 973aee5: Require Effect 4.1.
    - @party-stack/gitoxide@0.1.0
