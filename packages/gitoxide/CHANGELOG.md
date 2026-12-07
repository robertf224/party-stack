# @party-stack/gitoxide

## 0.2.0

### Minor Changes

- e875e13: `Git.changedFiles(from, to)` lists the paths whose entries differ between two revisions' trees, through a gitoxide tree diff. `GitBuildContext` gains `baseCommit`: in GitHub Actions, a pull request's base commit or the commit a push replaced; none for a new branch or a local build. Code that builds a `GitBuildContextService` by hand needs to set it.
