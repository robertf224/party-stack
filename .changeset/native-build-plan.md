---
"@party-stack/rust-build-config": minor
---

`napi-packages github-matrix` only counts changes that affect a binary: Rust and Cargo files, the toolchain, a napi package, rust-build-config, or the native workflow. Without `--all`, `--changed-since` builds and tests every target when the binaries changed, besides the packages being released, and an unknown revision counts as a change. Every target cross-compiles from x64 Linux, macOS through cargo-zigbuild and Windows through cargo-xwin, so `napi-packages test` runs only there, testing the napi packages themselves.
