# gix

`@party-stack/gix` is a Node binding over [gitoxide](https://github.com/GitoxideLabs/gitoxide),
built with [napi-rs](https://napi.rs). It exists for `@party-stack/effect-git`'s local layer;
use that package instead of this one.

Every method returns a promise, and its work runs off the JavaScript thread. A git failure
resolves as a `GitFailure` value instead of rejecting, so gitoxide's error class
(`NotFound`, `Conflict`, `Retryable` and so on) survives the boundary. A rejected promise
means a bug in the binding.

The binding covers what reading history needs: discovering a repository, resolving
revisions, HEAD, commits, first-parent and filtered logs, merge bases, references, and files
at a revision. It has no network, index, or work tree support yet.

## Platforms

Prebuilt binaries ship as optional dependencies for macOS (arm64, x64), Linux glibc 2.17+
(x64, arm64), and Windows (x64).

## Development

Building needs a Rust toolchain from [rustup](https://rustup.rs). `vp run @party-stack/gix#build`
builds the binding for this machine into `lib/`. Its check task runs `cargo fmt` and
`cargo clippy`.

The `gix bindings` workflow builds every platform on pull requests that change this package.
The Publish workflow runs it again before publishing a new version, then publishes the
platform packages ahead of this one.
