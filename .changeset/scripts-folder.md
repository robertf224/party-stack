---
"@party-stack/build-config": minor
---

Type-check scripts, which run with `vpx` and are never built. The app preset now includes `scripts/**/*.ts`. Libraries add `scripts/tsconfig.json` extending the new `@party-stack/build-config/scripts/tsconfig.json`, which gives scripts their own program so library declarations keep `rootDir` at `src`. The base preset's `include` also covers `.tsx`, so the React preset no longer overrides it.
