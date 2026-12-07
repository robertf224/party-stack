# @party-stack/vite-plus-affected

## 0.1.0

### Minor Changes

- e875e13: Add `@party-stack/vite-plus-affected`: `vp-affected <tasks>` runs Vite+ tasks only in the packages a change affects and their dependents. It finds changed files through `@party-stack/effect-git`, traces lockfile changes to the projects whose installed dependencies differ with pnpm's lockfile reader and walker, and defaults to the pull request's base, or the commit a push replaced, in GitHub Actions.

### Patch Changes

- Updated dependencies [e875e13]
    - @party-stack/effect-git@0.2.0
