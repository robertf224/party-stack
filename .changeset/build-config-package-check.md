---
"@party-stack/build-config": minor
---

The library preset's `check` task also checks the package's package.json, with the new `party-stack-package-check` command. A package with `exports`, `main` or `module` must declare `sideEffects`: `false` if importing its modules only defines exports, or a list of the files whose import runs code, such as CSS or a polyfill.
