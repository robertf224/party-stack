---
"@party-stack/build-config": minor
"@party-stack/tanstack-start-build-config": patch
---

Effect and React are now mixins on the two base presets instead of presets of their own. Each mixin lives under `mixins/`.

- Effect: wrap a package's config in `withEffect` from `@party-stack/build-config/mixins/effect`, as in `defineLibraryConfig(withEffect({...}))` or `defineAppConfig(withEffect({...}))`, and list `@party-stack/build-config/mixins/effect/tsconfig.json` after the base in `extends`. `withEffect` passes a framework preset's own options through, so a TanStack Start app can use it too.
- React: list `@party-stack/build-config/mixins/react/tsconfig.json` after the base in `extends`, as in `["@party-stack/build-config/tsconfig.json", "@party-stack/build-config/mixins/react/tsconfig.json"]`.
- Removed: the `@party-stack/build-config/effect` export with `defineEffectLibraryConfig` and `defineEffectAppConfig`, and `effect/tsconfig.json`, `effect/app/tsconfig.json` and `react/tsconfig.json`.
- `app/tsconfig.json` no longer includes React's JSX setting; React apps add the React mixin. The TanStack Start TSConfig already does.
- App `check` tasks no longer rerun when only a package's directory listing changes, as for libraries.
