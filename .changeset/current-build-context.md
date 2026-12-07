---
"@party-stack/effect-git": minor
"@party-stack/build-config": minor
---

effect-git's `CurrentBuildContext.layer` provides the build context from the run in GitHub Actions and from the checkout elsewhere, so programs no longer choose between `GitHubActions.layer` and `LocalBuildContext.layer` themselves.

Scripts get their own TypeScript program in every package: `app/tsconfig.json` no longer includes `scripts/`, so an app with TypeScript scripts adds a `scripts/tsconfig.json` that extends `@party-stack/build-config/scripts/tsconfig.json`, as libraries already do. Scripts are Node programs run with `vpx`, apart from the app's browser and server code. Both presets find tests under `scripts/` as well as `src/`.
