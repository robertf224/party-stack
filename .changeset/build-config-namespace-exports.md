---
"@party-stack/build-config": minor
---

Unbundled ESM libraries leave imports between their own modules (relative `.js` imports) as written, as `tsc` emits them. Rolldown no longer rewrites `export * as X` into an object assembled at runtime, which kept every export of X once any was used, so bundlers tree-shake namespace exports by member, as with Effect's modules. Libraries that bundle themselves or build CommonJS, and relative imports of other files such as CSS, are unchanged. A library's output changes the next time it is built and released.
