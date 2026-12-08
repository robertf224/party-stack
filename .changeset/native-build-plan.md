---
"@party-stack/rust-build-config": major
---

napi packages build every release target from x64 Linux in a cached `build-targets` task, replacing `build-target <target>`: macOS through cargo-zigbuild and Windows through cargo-xwin, installed from PyPI on first use. In CI, a napi package's `test` builds them first, so CI and Publish build the binaries in the normal task graph, and the remote task cache skips the build when the crate didn't change. `napi-packages github-matrix` and `napi-packages test` are gone, along with the per-platform workflow they planned.
