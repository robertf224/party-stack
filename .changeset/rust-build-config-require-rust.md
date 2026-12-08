---
"@party-stack/rust-build-config": patch
---

Tasks run Cargo through `napi-packages cargo-lint` and `napi-packages cargo-test`, and `build` and `artifact` check for Cargo first, so a machine without Rust gets install instructions instead of a missing-executable error.
