# Rust build config

`@party-stack/rust-build-config` gives Rust crates in a Vite+ workspace their tasks, and builds and
publishes napi-rs packages with the `napi-packages` command.

Each crate is a workspace package with a `package.json` and is part of the root Cargo workspace,
which shares `Cargo.lock`, `rust-toolchain.toml` and `target/`. Rust-only crates live under
`crates/`; a napi-rs crate lives inside the npm package it builds, under `packages/`. Cargo runs in
the package's directory, so no task needs the crate's name.

```ts
// vite.config.ts of a Rust-only crate: check (vp check, cargo fmt, cargo clippy) and test.
import { defineRustCrateConfig } from "@party-stack/rust-build-config";
export default defineRustCrateConfig();
```

```ts
// vite.config.ts of an npm package built from a napi-rs crate.
import { defineNapiConfig } from "@party-stack/rust-build-config";
export default defineNapiConfig();
```

A napi package gets `check`, plus:

- `build`: the binding for this machine, into `lib/` with its JavaScript loader.
- `build-target <target>`: one release target, into `dist/`. It loads the binary when the
  target is this machine's, and skips targets the package doesn't list in `napi.targets`.
- `publish-platforms [--dry-run]`: one npm package per platform, before Changesets publishes this
  package. It skips packages that aren't being released, and versions npm already has.
  It authenticates like Changesets: npm's trusted publishing, or `NPM_TOKEN` when it's set.

Tasks run Cargo through `napi-packages` (`cargo-lint`, `cargo-test`, `build` and `artifact`), which
fails with install instructions when `cargo` isn't on `PATH`. vp resolves every program a task
names before running it, so a task that named `cargo` directly could only report a missing
executable.

Task inputs are the crate's sources and the workspace's Cargo files, never `target/`.

## Regular crates and napi-rs packages

A regular crate builds with Cargo alone. Other crates depend on it, or it builds a program, and the
`ci` task checks and tests it like any package.

A napi-rs package is different because it ships compiled code to npm:

- Its crate builds a `cdylib`: a shared library that Node loads through Node-API, Node's stable C
  interface. `#[napi]` functions and classes become its JavaScript exports.
- napi-rs generates the JavaScript loader and TypeScript declarations that pick the binary for the
  current platform.
- The binary only runs on the OS, CPU and C library it was built for. So every target is built,
  cross-compiled from x64 Linux, and published as its own npm package. The main package
  lists them as `optionalDependencies`, and npm installs the one that matches.
- `cargo test` can't run its exports, because they need Node to load them. Test it from
  JavaScript.

## Releasing

`napi-packages github-matrix` runs at the workspace root and finds every package with a `napi` field. It
prints the targets to build as a GitHub Actions matrix, with the runner for each:

- Without `--all`, it covers only packages being released. Changesets publishes a version that isn't
  on npm yet, once no changesets are pending.
- `release=true` says that publishing will need their binaries.

The repository's `native` workflow runs the plan, then `vp run -r build-target <target>` on each
runner. With `--changed-since <revision>`, it also builds and tests every target when the binaries may
have changed since then: Rust or Cargo files, the toolchain, a napi package, this package, or the
native workflow changed. Packages that only use a binary are tested in CI against its Linux build, so
changes to them don't count.

- Pull requests pass `--all --changed-since HEAD^1`: build and test only when the pull request changes
  the binaries, and release nothing.
- Publish passes `--changed-since` with the commit the push replaced. Besides the packages being
  released, a change builds and tests every platform there, with the remote task cache writable, so
  each platform's cache is filled for the pull requests after it.

Every target cross-compiles on x64 Linux: Linux glibc targets with napi-rs's toolchain, macOS with
cargo-zigbuild, and Windows with cargo-xwin, which the workflow installs. Only the x64 Linux build can
load there, so its job runs `napi-packages test`, which tests every napi package.
The Publish workflow downloads the binaries and runs `vp run -r publish-platforms` before Changesets. Adding a napi package needs no workflow changes.
