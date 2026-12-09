# @party-stack/vite-plus-affected

## 0.2.0

### Minor Changes

- 03bce83: `vp-affected --list <task>` lists only the affected packages that define the task.

### Patch Changes

- Updated dependencies [03bce83]
    - @party-stack/effect-git@0.4.0

## 0.1.3

### Patch Changes

- 125cee3: Declare `sideEffects` in package.json, so bundlers can drop the modules an app imports but doesn't use. `@party-stack/design-system` lists its CSS.
- Updated dependencies [125cee3]
    - @party-stack/effect-git@0.3.1

## 0.1.2

### Patch Changes

- Updated dependencies [1785c28]
    - @party-stack/effect-git@0.3.0

## 0.1.1

### Patch Changes

- 37bb929: `vp-affected` runs a task only in the affected packages that define it, and runs nothing, successfully, when none does. Before, a change that reached no package with the task made `vp run` fail with "Task not found". It reads dependents from Vite+'s task graph, takes one task and passes the arguments after it to the task, as `vp run` does, and `--list` prints dependents too.

## 0.1.0

### Minor Changes

- e875e13: Add `@party-stack/vite-plus-affected`: `vp-affected <tasks>` runs Vite+ tasks only in the packages a change affects and their dependents. It finds changed files through `@party-stack/effect-git`, traces lockfile changes to the projects whose installed dependencies differ with pnpm's lockfile reader and walker, and defaults to the pull request's base, or the commit a push replaced, in GitHub Actions.

### Patch Changes

- Updated dependencies [e875e13]
    - @party-stack/effect-git@0.2.0
