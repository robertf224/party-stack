# @party-stack/rust-build-config

## 0.1.2

### Patch Changes

- 0ca57d8: Tasks run Cargo through `napi-packages cargo-lint` and `napi-packages cargo-test`, and `build` and `artifact` check for Cargo first, so a machine without Rust gets install instructions instead of a missing-executable error.

## 0.1.1

### Patch Changes

- 973aee5: Require Effect 4.1.
- 7aa2cf1: `napi-packages publish` no longer asks napi-rs to create a GitHub release for the version. It only publishes the platform packages to npm.
