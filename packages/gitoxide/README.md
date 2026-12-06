# gitoxide

`@party-stack/gitoxide` is a Node binding over [gitoxide](https://github.com/GitoxideLabs/gitoxide),
built with [napi-rs](https://napi.rs). It exists for `@party-stack/effect-git`'s local layer;
use that package instead of this one.

Every method returns a promise, and its work runs off the JavaScript thread. A git failure
resolves as a `GitFailure` value instead of rejecting, so gitoxide's error class
(`NotFound`, `Conflict`, `Retryable` and so on) survives the boundary. A rejected promise
means a bug in the binding.

The binding covers what reading history needs: discovering a repository, resolving
revisions, HEAD, commits, first-parent and filtered logs, merge bases, references, and files
at a revision. It has no network, index, or work tree support yet.

The package and its Rust crate are named after gitoxide. Its own crate is `gix`.

## Platforms

Prebuilt binaries ship as optional dependencies for macOS (arm64, x64), Linux glibc 2.17+
(x64, arm64), and Windows (x64).

## Development

Building needs [rustup](https://rustup.rs). The repository's `rust-toolchain.toml` pins the Rust
version, and rustup installs it on the first build.

- `build` builds the binding for this machine into `lib/`.
- `check` runs `vp check`, `cargo fmt` and `cargo clippy` for this crate.
- `build-target <target>` builds one release target into `artifacts/`, and loads it when the target
  is this machine's.
- `release-status` reports whether the Publish workflow will publish the current version.
- `publish-platforms [--dry-run]` publishes one npm package per platform from `artifacts/`.

The `gitoxide bindings` workflow runs `build-target` on every platform for pull requests that change
this package. The Publish workflow runs it before publishing a new version, then
`publish-platforms`, then Changesets publishes this package.
