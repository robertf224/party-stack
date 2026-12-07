---
"@party-stack/build-config": minor
"@party-stack/tanstack-start-build-config": patch
---

Effect and React are now mixins on the two base presets instead of presets of their own.

- Vite: wrap a package's config in `withEffect` from `@party-stack/build-config/effect`, as in `defineLibraryConfig(withEffect({...}))` or `defineAppConfig(withEffect({...}))`. It also passes a framework preset's own options through, so a TanStack Start app can use it. `defineEffectLibraryConfig` and `defineEffectAppConfig` are removed.
- TSConfig: `effect/tsconfig.json` and `react/tsconfig.json` now hold only their own options, so list them after a base in `extends`: replace `"extends": "@party-stack/build-config/react/tsconfig.json"` with `["@party-stack/build-config/tsconfig.json", "@party-stack/build-config/react/tsconfig.json"]`, and likewise for Effect. Extended alone, they no longer bring the strict base settings. `effect/app/tsconfig.json` is removed; an Effect app lists `app/tsconfig.json` first.
- `app/tsconfig.json` no longer includes React's JSX setting; React apps add `react/tsconfig.json`. The TanStack Start TSConfig already does.
- App `check` tasks no longer rerun when only a package's directory listing changes, as for libraries.
