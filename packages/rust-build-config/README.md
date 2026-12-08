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
- `build-targets`: every target in `napi.targets`, into `dist/`, cross-compiled from x64 Linux. It's
  cached on the crate's inputs, so it only builds when they change, and it loads the binary for this
  machine's target. `napi-packages artifact <target>` builds one.
- `test`, in CI: builds every release target first, after any `test` the package defines. Pass
  `{ buildTargetsInTest }` as `defineNapiConfig`'s second argument to choose.
- `publish-platforms [--dry-run]`: one npm package per platform, before Changesets publishes this
  package. It skips packages that aren't being released, and versions npm already has.
  It authenticates like Changesets: npm's trusted publishing, or `NPM_TOKEN` when it's set.

Tasks run Cargo through `napi-packages` (`cargo-lint`, `cargo-test`, `build` and `artifacts`), which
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

Every target cross-compiles on x64 Linux: Linux glibc targets with napi-rs's own toolchain, which
links against glibc 2.17, macOS with cargo-zigbuild and Zig, and Windows with cargo-xwin. The first
build that needs cargo-zigbuild or cargo-xwin installs it from PyPI, at a pinned version, into a
virtual environment under `node_modules/.cache/napi-packages`, so it needs Python 3. cargo-xwin
downloads Microsoft's CRT and Windows SDK to link against, under Microsoft's license.

CI's `vp run ci` runs each napi package's `test`, which builds every target first. `build-targets` is
cached on the crate's inputs, so a change that doesn't touch Rust restores the binaries from the remote
task cache, which the Publish workflow fills from main. Only x64 Linux binaries load on CI's runner;
packages that use them are tested against the Linux build.

The Publish workflow runs `vp run ci`, then `vp run -r publish-platforms` before Changesets, which
publishes `dist/`'s binaries for each napi package being released. Adding a napi package needs no
workflow changes.
