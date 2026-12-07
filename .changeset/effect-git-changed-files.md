---
"@party-stack/effect-git": minor
"@party-stack/gitoxide": minor
---

`Git.changedFiles(from, to)` lists the paths whose entries differ between two revisions' trees, through a gitoxide tree diff. `GitBuildContext` gains `baseCommit`: in GitHub Actions, a pull request's base commit or the commit a push replaced; none for a new branch or a local build. Code that builds a `GitBuildContextService` by hand needs to set it.
