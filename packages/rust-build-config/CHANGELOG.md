# @party-stack/rust-build-config

## 0.1.4

### Patch Changes

- 125cee3: Declare `sideEffects` in package.json, so bundlers can drop the modules an app imports but doesn't use. `@party-stack/design-system` lists its CSS.

## 0.1.3

### Patch Changes

- 597b9f9: `napi-packages publish` no longer requires `NPM_TOKEN`, so platform packages can publish through npm's trusted publishing.

## 0.1.2

### Patch Changes

- 0ca57d8: Tasks run Cargo through `napi-packages cargo-lint` and `napi-packages cargo-test`, and `build` and `artifact` check for Cargo first, so a machine without Rust gets install instructions instead of a missing-executable error.

## 0.1.1

### Patch Changes

- 973aee5: Require Effect 4.1.
- 7aa2cf1: `napi-packages publish` no longer asks napi-rs to create a GitHub release for the version. It only publishes the platform packages to npm.
