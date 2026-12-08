---
"@party-stack/rust-build-config": minor
---

`napi-packages github-matrix` only counts changes that affect a binary: Rust and Cargo files, the toolchain, a napi package, rust-build-config, or the native workflow. Without `--all`, `--changed-since` builds and tests every target when the binaries changed, besides the packages being released. `napi-packages test` tests the napi packages themselves, since packages that use them are tested against the Linux build.
