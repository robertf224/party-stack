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
version, and rustup installs it on the first build. `vp run @party-stack/gitoxide#build` builds the
binding for this machine into `lib/`. The root `check-rust` task formats and lints the crate.

The `gitoxide bindings` workflow builds every platform on pull requests that change this package.
The Publish workflow runs it again before publishing a new version, then publishes the
platform packages ahead of this one.
