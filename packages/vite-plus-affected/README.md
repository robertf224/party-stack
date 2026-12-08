# Vite+ affected

`@party-stack/vite-plus-affected` runs [Vite+](https://viteplus.dev) tasks only in the packages a change affects. Vite+'s cache already skips unchanged builds and tests; this is for tasks that can't be cached and shouldn't run everywhere, like deploying or publishing.

```bash
vp exec vp-affected deploy                 # in GitHub Actions: since the pull request's base, or the commit a push replaced
vp exec vp-affected --since main test:e2e  # anywhere: since a revision you name
vp exec vp-affected --since main --list    # print the affected packages instead
vp exec vp-affected --since main --list deploy  # only those that define deploy
```

It finds the packages a change reaches, adds every package that depends on them from Vite+'s own package graph (`vp run --json`), and runs the task with `vp run` in those that define it. When none does, as when a change only touches libraries and the task is `deploy`, it says so and runs nothing. Arguments after the task go to the task, as with `vp run`.

## What counts as a change

It compares `HEAD` with the base revision through [`@party-stack/effect-git`](../effect-git):

- **Files:** a package is affected when a file under it changed.
- **The lockfile:** when `pnpm-lock.yaml` changed, it reads both versions with pnpm's own reader and walks each project's installed dependencies, transitively, with pnpm's lockfile walker. A project is affected when anything it installs differs: a version, a resolved peer, a patch or a source. Reformatting the lockfile, or bumping a dependency of one app, affects only the projects that install something different.
- **Everything:** a change to a file every package builds with affects every package: the root `package.json`, `pnpm-workspace.yaml`, `.pnpmfile.cjs`, `.npmrc` and the root `vite.config.*`. So does a change to the workspace root's own dependencies, or a base revision missing from history, as in a shallow clone. CI checkouts need enough history to include the base: `fetch-depth: 0` is simplest.

Outside GitHub Actions there is no base to default to, so it asks for `--since`. In a GitHub Actions run without one, such as the first push of a branch, it runs everywhere.

## In a workspace

Install it at the workspace root and call it from CI after building:

```yaml
- run: vp run ci
- run: vp exec vp-affected deploy
```

The same selection is available as an Effect program, `affected`, which needs `Git` and `LocalRepository` from `@party-stack/effect-git`'s `LocalGit.layer`.
