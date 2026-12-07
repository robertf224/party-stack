---
"@party-stack/effect-git": minor
"@party-stack/build-config": minor
---

effect-git's `CurrentBuildContext.layer` provides the build context from the run in GitHub Actions and from the checkout elsewhere, so programs no longer choose between `GitHubActions.layer` and `LocalBuildContext.layer` themselves. The app preset finds tests under `scripts/` as well as `src/`, since app scripts are already part of the app's TSConfig.
