---
"@party-stack/build-config": minor
---

Library builds keep imports between a library's own modules as written, as `tsc` emits them, through a `keepRelativeImports` Rolldown plugin in the pack defaults. Rolldown no longer rewrites `export * as X` into an object assembled at runtime, which kept every export of X once any was used, so bundlers tree-shake namespace exports by member, as with Effect's modules (https://github.com/rolldown/rolldown/issues/7874). The plugin fails a build whose output imports a file it doesn't emit. Bundled and CommonJS libraries opt out with `pack: { plugins: [] }`. A library's output changes the next time it is built and released.
