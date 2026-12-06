# Rust build config

`@party-stack/rust-build-config` gives Rust crates in a Vite+ workspace their tasks, and builds and
publishes napi-rs packages with the `napi-release` command.

Each crate is a workspace package with a `package.json` and is listed in the root Cargo workspace,
which shares `Cargo.lock`, `rust-toolchain.toml` and `target/`. Cargo runs in the package's
directory, so no task needs the crate's name.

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
- `build-target <target>`: one release target, into `artifacts/`. It loads the binary when the
  target is this machine's, and skips targets the package doesn't list in `napi.targets`.
- `publish-platforms [--dry-run]`: one npm package per platform, before Changesets publishes this
  package. It skips packages that aren't being released, and versions npm already has.

Task inputs are the crate's sources and the workspace's Cargo files, never `target/`.

## Releasing

`napi-release plan` runs at the workspace root and finds every package with a `napi` field. It
prints the targets to build as a GitHub Actions matrix, with the runner for each:

- Without `--all`, it covers only packages being released. Changesets publishes a version that isn't
  on npm yet, once no changesets are pending.
- `release=true` says that publishing will need their binaries.

The repository's `native` workflow runs the plan, then `vp run -r build-target <target>` on each
runner. The Publish workflow downloads the binaries and runs `vp run -r publish-platforms` before
Changesets. Adding a napi package needs no workflow changes.
