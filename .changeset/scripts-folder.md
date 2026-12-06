---
"@party-stack/build-config": minor
---

Type-check `scripts/**/*.ts` in the library, React, and app TypeScript presets. Scripts run with `vpx` and stay out of builds, which start from `src`. The library preset's `rootDir` is now the package directory; `vp pack` still lays out `lib/` from `src`.
